import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { config } from "./config.ts";
import { pool, tx } from "./db.ts";
import { AppError, badRequest, conflict, forbidden } from "./errors.ts";
import { rateLimit } from "./ratelimit.ts";
import { point, reply } from "./schemas.ts";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export type User = { id: string; role: Role };

declare module "fastify" {
  interface FastifyRequest {
    user: User;
  }
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await scryptAsync(password, salt, 32)).toString("hex")}`;
}

async function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(await scryptAsync(password, salt, 32), Buffer.from(hash, "hex"));
}

export const signToken = (user: User) =>
  jwt.sign({ role: user.role }, config.jwtSecret, { subject: user.id, algorithm: "HS256", expiresIn: "7d" });

const unauthorized = (msg: string) => new AppError(401, "UNAUTHORIZED", msg);

export function verifyToken(token: string): User {
  try {
    // Pinning the algorithm blocks "alg: none" style forgeries.
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as jwt.JwtPayload;
    return { id: p.sub!, role: p.role };
  } catch {
    throw unauthorized("Token is invalid or expired");
  }
}

/** Route guard. No roles listed means any signed-in user. Runs before validation. */
export function requireAuth(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    // EventSource in browsers cannot set headers, so tracking also accepts ?token=.
    const queryToken = req.routeOptions.url?.endsWith("/track") ? (req.query as any)?.token : undefined;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : queryToken;
    if (!token) throw unauthorized("Send an Authorization: Bearer <token> header");
    req.user = verifyToken(token);
    await rateLimit(`user:${req.user.id}`, config.rateLimitPer10s, 10);
    if (roles.length && !roles.includes(req.user.role)) {
      throw forbidden(`This needs one of these roles: ${roles.join(", ")}`);
    }
  };
}

export async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',$1,$2)
     ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

export async function authRoutes(app: FastifyInstance) {
  const email = { type: "string", pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", maxLength: 200 };

  app.post("/api/auth/register", {
    schema: {
      tags: ["auth"],
      summary: "Create a customer, restaurant or rider account",
      body: {
        type: "object",
        required: ["name", "email", "password", "role"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100 },
          email,
          password: { type: "string", minLength: 8, maxLength: 200 },
          role: { type: "string", enum: ["customer", "restaurant", "rider"] },
          location: { ...point, description: "Required for restaurants. For customers it is the default drop-off." },
          capacity: { type: "integer", minimum: 1, maximum: 5, description: "Riders only. Default 2." },
        },
      },
      response: { 201: reply("The new user and their token") },
    },
  }, async (req, res) => {
    await rateLimit(`register:${req.ip}`, 60, 60);
    const b = req.body as any;
    if (b.role === "restaurant" && !b.location) throw badRequest("Restaurants must send a location");
    const hash = await hashPassword(b.password);
    const id = await tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [b.role, b.name, b.email.toLowerCase(), hash, b.location?.lat ?? null, b.location?.lng ?? null],
      );
      if (!rows[0]) throw conflict("EMAIL_TAKEN", "An account with this email already exists");
      if (b.role === "rider") {
        await c.query("INSERT INTO riders (id, capacity) VALUES ($1,$2)", [rows[0].id, b.capacity ?? 2]);
      }
      return rows[0].id as string;
    });
    res.code(201);
    return { id, role: b.role, token: signToken({ id, role: b.role }) };
  });

  app.post("/api/auth/login", {
    schema: {
      tags: ["auth"],
      summary: "Exchange email and password for a JWT",
      body: {
        type: "object",
        required: ["email", "password"],
        properties: { email, password: { type: "string", minLength: 1, maxLength: 200 } },
      },
      response: { 200: reply("User id, role and token") },
    },
  }, async (req) => {
    const b = req.body as { email: string; password: string };
    const address = b.email.toLowerCase();
    await rateLimit(`login:${address}`, 10, 60);
    const { rows } = await pool.query("SELECT id, role, password_hash FROM users WHERE email = $1", [address]);
    const user = rows[0];
    // Same message for both cases, so the endpoint does not reveal which emails exist.
    if (!user?.password_hash || !(await verifyPassword(b.password, user.password_hash))) {
      throw unauthorized("Wrong email or password");
    }
    return { id: user.id, role: user.role, token: signToken(user) };
  });
}
