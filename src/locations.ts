/**
 * Rider positions live only in Redis:
 *   riders:geo   GEO set, one entry per rider, overwritten by each ping
 *   riders:seen  sorted set, rider id scored by the time of the last ping
 * A ping is O(log n), never touches Postgres, and memory grows with riders, not with pings.
 */
import { config } from "./config.ts";
import { redis } from "./redis.ts";
import type { Point } from "./geo.ts";

const GEO = "riders:geo";
const SEEN = "riders:seen";
export const riderChannel = (riderId: string) => `rider:${riderId}`;

export type RiderPosition = Point & { updated_at: string; online: boolean };

const cutoff = () => Date.now() - config.riderOfflineSec * 1000;

export async function saveLocation(riderId: string, p: Point) {
  const at = Date.now();
  const position: RiderPosition = { ...p, updated_at: new Date(at).toISOString(), online: true };
  await redis
    .multi()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, at, riderId)
    .publish(riderChannel(riderId), JSON.stringify(position)) // whoever tracks this rider gets it
    .exec();
  return position;
}

/** Online riders within the radius, nearest first. */
export async function nearestOnlineRiders(center: Point, radiusKm: number) {
  const found = (await redis.geosearch(
    GEO, "FROMLONLAT", center.lng, center.lat, "BYRADIUS", radiusKm, "km", "ASC", "WITHDIST",
  )) as unknown as [string, string][];
  if (!found.length) return [];
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  const oldest = cutoff();
  return found
    .map(([riderId, km], i) => ({ riderId, distanceKm: Number(km), seenAt: Number(seen[i] ?? 0) }))
    .filter((r) => r.seenAt > oldest);
}

export async function getPosition(riderId: string): Promise<RiderPosition | null> {
  const [pos, seen] = await Promise.all([redis.geopos(GEO, riderId), redis.zscore(SEEN, riderId)]);
  if (!pos[0] || !seen) return null;
  return {
    lng: Number(pos[0][0]),
    lat: Number(pos[0][1]),
    updated_at: new Date(Number(seen)).toISOString(),
    online: Number(seen) > cutoff(),
  };
}

export const countOnline = () => redis.zcount(SEEN, cutoff(), "+inf");

/**
 * Silent riders already fail the time check above, so this is only about keeping the GEO set small.
 * We keep a rider for 10 minutes after they go quiet so customers still see a last known position.
 * One Lua script, so a ping cannot land between the read and the delete.
 */
const PRUNE = `
local old = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 500)
if #old > 0 then
  redis.call('ZREM', KEYS[1], unpack(old))
  redis.call('ZREM', KEYS[2], unpack(old))
end
return #old`;
export const pruneSilentRiders = () => redis.eval(PRUNE, 2, SEEN, GEO, cutoff() - 600_000);
