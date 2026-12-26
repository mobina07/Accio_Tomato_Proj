export type Point = { lat: number; lng: number };

/** Great-circle distance in km. */
export function distanceKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const SPEED_KMH = 20; // average scooter speed in city traffic
const ROAD_FACTOR = 1.3; // roads are longer than straight lines
export const PREP_MIN = 15;
const FIND_RIDER_MIN = 5; // typical time to assign a rider and have them reach the restaurant
const HANDOVER_MIN = 1;

export const travelMin = (a: Point, b: Point) => ((distanceKm(a, b) * ROAD_FACTOR) / SPEED_KMH) * 60;

export type EtaInput = {
  status: string;
  restaurant: Point;
  dropoff: Point;
  hasRider: boolean;
  acceptedAt: Date | null;
  pickedUpAt: Date | null;
};

/** Minutes until delivery: the sum of the stages this order still has to go through. */
export function etaMinutes(o: EtaInput, rider: Point | null, now = Date.now()): number | null {
  if (o.status === "CANCELLED") return null;
  if (o.status === "DELIVERED") return 0;
  const since = (d: Date | null) => (d ? (now - d.getTime()) / 60000 : 0);
  const lastLeg = travelMin(o.restaurant, o.dropoff) + HANDOVER_MIN;

  switch (o.status) {
    case "PLACED":
      return PREP_MIN + FIND_RIDER_MIN + lastLeg;
    case "ACCEPTED":
      return Math.max(PREP_MIN - since(o.acceptedAt), 2) + FIND_RIDER_MIN + lastLeg;
    case "READY":
      return (o.hasRider && rider ? travelMin(rider, o.restaurant) + HANDOVER_MIN : FIND_RIDER_MIN) + lastLeg;
    default: // PICKED_UP: live position if we have one, otherwise time already spent on the road
      return rider ? travelMin(rider, o.dropoff) + HANDOVER_MIN : Math.max(lastLeg - since(o.pickedUpAt), 1);
  }
}

export function etaFields(minutes: number | null) {
  return {
    eta_seconds: minutes === null ? null : Math.round(minutes * 60),
    eta_minutes: minutes === null ? null : Math.ceil(minutes),
  };
}
