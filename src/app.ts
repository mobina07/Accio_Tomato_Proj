import { readFile } from "node:fs/promises";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify from "fastify";
import { evalRoutes, restaurantRoutes, riderRoutes } from "./actors.ts";
import { authRoutes } from "./auth.ts";
import { pool } from "./db.ts";
import { registerErrorHandling } from "./errors.ts";
import { orderRoutes } from "./orders.ts";
import { mockProviderRoutes, paymentRoutes } from "./payments.ts";
import { redis } from "./redis.ts";
import { reply } from "./schemas.ts";
import { supportRoutes } from "./support.ts";
import { trackingRoutes } from "./tracking.ts";

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "warn",
      // Tracking may carry ?token=, so query strings stay out of the logs.
      serializers: { req: (r) => ({ method: r.method, url: r.url?.split("?")[0] }) },
    },
    trustProxy: true, // the platform's proxy sets the client IP
    bodyLimit: 256 * 1024,
    forceCloseConnections: true,
    // Fastify converts "5" to 5 by default. An API should reject wrong types instead.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: true } },
  });
  registerErrorHandling(app);

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Tomato Live API",
        version: "1.0.0",
        description:
          "Order dispatch and live tracking. Money is in rupees. " +
          "Every error has the form `{ error: { code, message, details? } }`.",
      },
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  for (const routes of [
    authRoutes, orderRoutes, riderRoutes, restaurantRoutes, trackingRoutes, paymentRoutes, mockProviderRoutes, supportRoutes, evalRoutes,
  ]) await app.register(routes);

  // The demo screen: one static file that uses only the public API.
  const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  app.get("/", { schema: { hide: true } }, async (_req, res) => res.type("text/html; charset=utf-8").send(page));
  app.get("/health", {
    schema: { tags: ["ops"], summary: "Checks Postgres and Redis", response: { 200: reply("Healthy") } },
  }, async () => {
    await Promise.all([pool.query("SELECT 1"), redis.ping()]);
    return { ok: true };
  });
  return app;
}
