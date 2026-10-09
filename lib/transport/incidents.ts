/**
 * incidents.ts — Longdo live traffic INCIDENTS (accidents, floods, road closures,
 * breakdowns, construction) + a haversine "near me" filter.
 *
 * Iron Rule 0: on any failure return [] — never invent an incident. The map layer
 * (app/api/traffic-events) and the /ai narration share this module so there is
 * exactly one source for the kind of thing a plan may warn about.
 */

export type TrafficIncident = {
  eid: string;
  title: string;    // Thai
  titleEn: string;
  lat: number;
  lng: number;
  icon: string;
  severity: string;
};

const FEED = "https://event.longdo.com/feed/json";

/** Haversine distance in km. */
export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/**
 * Incidents within `radiusKm` of a point, nearest first. Capped so a nationwide
 * feed can never bury the caller — the most relevant few are what the UI narrates.
 */
export function nearIncidents(
  events: TrafficIncident[],
  lat: number,
  lng: number,
  radiusKm = 8,
  limit = 5,
): TrafficIncident[] {
  return events
    .map((e) => ({ e, d: distanceKm(lat, lng, e.lat, e.lng) }))
    .filter((x) => x.d <= radiusKm)
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.e);
}

/** Fetch the live nationwide Longdo feed, normalised. [] on any failure. */
export async function fetchTrafficIncidents(signal?: AbortSignal): Promise<TrafficIncident[]> {
  try {
    const r = await fetch(FEED, { signal: signal ?? AbortSignal.timeout(7000) });
    if (!r.ok) return [];
    const raw = (await r.json()) as Array<Record<string, string | undefined>>;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((e) => {
        const lat = Number(e.latitude);
        const lng = Number(e.longitude);
        return {
          eid: String(e.eid ?? ""),
          title: String(e.title ?? ""),
          titleEn: String(e.title_en ?? e.title ?? ""),
          lat,
          lng,
          icon: String(e.icon ?? ""),
          severity: String(e.severity ?? ""),
        };
      })
      .filter((e) => Number.isFinite(e.lat) && Number.isFinite(e.lng));
  } catch {
    return [];
  }
}

/** Fetch + filter in one call — what the /ai narration wants. */
export async function nearbyIncidents(
  lat: number,
  lng: number,
  radiusKm = 8,
  signal?: AbortSignal,
): Promise<TrafficIncident[]> {
  return nearIncidents(await fetchTrafficIncidents(signal), lat, lng, radiusKm);
}
