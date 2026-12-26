import type { FastifyInstance } from "fastify";

/** Every error leaves the API as { error: { code, message, details? } }. */
export class AppError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (msg: string, details?: unknown) => new AppError(400, "VALIDATION_ERROR", msg, details);
export const forbidden = (msg = "You are not allowed to do this") => new AppError(403, "FORBIDDEN", msg);
export const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} not found`);
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details);

const body = (code: string, message: string, details?: unknown) => ({
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

export function registerErrorHandling(app: FastifyInstance) {
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send(body(err.code, err.message, err.details));
    }
    if (err.validation) {
      const details = err.validation.map((v: any) => ({
        field: (err.validationContext ?? "body") + (v.instancePath || ""),
        problem: v.message,
      }));
      return reply.code(400).send(body("VALIDATION_ERROR", "Request is invalid", details));
    }
    // Fastify's own client errors: broken JSON, body too large, wrong content type.
    if (err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send(body("BAD_REQUEST", err.message));
    }
    req.log.error(err);
    return reply.code(500).send(body("INTERNAL_ERROR", "Something went wrong"));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(body("NOT_FOUND", "Route not found")));
}
