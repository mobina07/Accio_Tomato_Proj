const env = process.env;

function num(name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got "${raw}"`);
  return value;
}

function secret(name: string, devFallback: string): string {
  const value = env[name];
  if (value) return value;
  if (env.NODE_ENV === "production") throw new Error(`${name} must be set in production`);
  return devFallback;
}

export const config = {
  port: num("PORT", 3000),
  databaseUrl: secret("DATABASE_URL", "postgres://tomato:tomato@localhost:55432/tomato"),
  redisUrl: secret("REDIS_URL", "redis://localhost:56379"),
  jwtSecret: secret("JWT_SECRET", "dev-only-secret"),
  webhookSecret: secret("PAYMENT_WEBHOOK_SECRET", "whsec_aiopen_r2_test"),
  webhookToleranceSec: 300,
  evalMode: env.EVAL_MODE === "true",
  runWorker: env.RUN_WORKER !== "false",
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,

  offerTtlSec: num("OFFER_TTL_SECONDS", 30),
  riderOfflineSec: num("RIDER_OFFLINE_SECONDS", 60),
  dispatchRadiusKm: num("DISPATCH_RADIUS_KM", 5),
  dispatchRetrySec: num("DISPATCH_RETRY_SECONDS", 2),
  // Batching: how much farther a rider may be and still win because they already
  // collect from the same restaurant, and how close the two drop-offs must be.
  batchBonusKm: num("BATCH_BONUS_KM", 0.5),
  batchDropKm: num("BATCH_DROP_KM", 2),

  rateLimitPer10s: num("RATE_LIMIT_PER_10S", 300),

  anthropicKey: env.ANTHROPIC_API_KEY,
  supportModel: env.SUPPORT_MODEL || "claude-opus-5-6",
};
