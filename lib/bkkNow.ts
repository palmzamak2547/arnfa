/**
 * bkkNow — "now" as a Date whose getHours()/getDate()/getDay() read BANGKOK wall-clock,
 * regardless of the runtime timezone. The Vercel server runs in UTC (a raw `new Date()` is
 * 7h behind Bangkok), and a tourist's device may be in any zone — both skew the "today /
 * start-hour / weekday" math that the forecast (always Asia/Bangkok) assumes. Same +offset
 * shift SkyHero uses for the sun. ponytail: a real instant is wrong here; we want wall-clock.
 */
export function bkkNow(): Date {
  return new Date(Date.now() + (new Date().getTimezoneOffset() + 420) * 60000);
}

/**
 * Extract wall-clock hour (0–23) from an ISO forecast timestamp without runtime timezone
 * drift (Vercel runs in UTC; `new Date("2026-06-01T15:00")` vs explicit offset differs).
 */
export function parseHourFromISO(hourISO: string): number {
  const m = /T(\d{1,2}):\d{2}/.exec(hourISO);
  if (m) {
    const h = Number(m[1]);
    if (h >= 0 && h <= 23) return h;
  }
  const d = new Date(hourISO);
  return Number.isFinite(d.getTime()) ? d.getHours() : 12;
}
