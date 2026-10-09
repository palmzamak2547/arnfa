import type { SeedDistrict } from "@/lib/plan/buildPlan";

/**
 * crowdApply — the PURE read-back transform (no I/O), so it runs identically on the
 * server (/api/plan, /api/ask) and the client (/plan builds the plan in the browser).
 * Given the crowd aggregate rows, refine each POI's seed profile:
 *   • move `confidence` by what the room actually said — up when thumbs confirm the
 *     heuristic, DOWN when visitors say the sky call was wrong (v1 only ever went up,
 *     so a place everyone disliked kept its synthetic confidence),
 *   • nudge `rainEnjoyment` toward what real visitors reported while it was raining —
 *     softly, so a couple of rain verdicts can't swing a place to either extreme,
 *   • attach poi.crowd = {n, okRate, rainN, rainOkRate} for the "เรียนรู้จาก N ครั้ง"
 *     chip and the "ยืนยันตอนฝนตก N ครั้ง" rain-proof signal.
 */
export type CrowdRow = { poi_id: string; n: number; ok: number; bad: number; rain_ok: number; rain_bad: number };

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const MIN_VERDICTS = 3; // below this a POI's crowd signal isn't trusted to move the plan
const MAX_CONFIDENCE = 0.95; // never claims certainty — the Iron Rule
const MIN_CONFIDENCE = 0.05;

/** Max confidence shift from crowd evidence: an all-thumbs-up room adds +0.15, an
 *  all-thumbs-down room subtracts −0.15. Confidence tracks verdicts, not volume. */
const CONF_SWING = 0.3;
/** Verdicts before crowd evidence counts at full strength (~12 thumbs). */
const FULL_STRENGTH_N = 12;
/** Rain verdicts needed before "good in rain?" is learned at all (too few = noise). */
const RAIN_LEARN_MIN = 2;
/** How far toward the rain verdict crowd moves the heuristic, at full strength. */
const RAIN_BLEND = 0.5;

/** 0 → 1 evidence weight: ramps with the verdict count so a handful of votes
 *  can't override 40 hand-tuned category heuristics. */
export function evidence(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1, n / FULL_STRENGTH_N);
}

/** Crowd-informed confidence: the heuristic, shifted by how the room split (v1 only
 *  added confidence — a POI everyone disliked kept its synthetic confidence). */
export function learnConfidence(base: number, okRate: number, n: number): number {
  const shifted = base + (okRate - 0.5) * CONF_SWING * evidence(n);
  return clamp01(Math.max(MIN_CONFIDENCE, Math.min(MAX_CONFIDENCE, shifted)));
}

/** Pull rainEnjoyment toward the rain verdict crowd, gently — a single "bad in rain"
 *  shouldn't halve the heuristic the way v1's fixed 0.5 blend did. */
export function learnRain(base: number, rainOkRate: number | null, rainN: number): number {
  if (rainOkRate === null) return base;
  const strength = Math.min(1, rainN / (FULL_STRENGTH_N / 2));
  return clamp01(base + (rainOkRate - base) * RAIN_BLEND * strength);
}

export function applyCrowdRows(district: SeedDistrict, rows: CrowdRow[] | null | undefined): SeedDistrict {
  if (!district.pois.length || !rows?.length) return district;
  const byId = new Map(rows.map((r) => [r.poi_id, r]));
  const pois = district.pois.map((p) => {
    const c = byId.get(p.id);
    if (!c || c.n < MIN_VERDICTS) return p;
    // ok+bad ≤ n — accept_swap/dismiss land in arnfa.feedback but never move the
    // aggregate, so they must not dilute the "how often was the sky call right" rate.
    const verdicts = Math.max(1, c.ok + c.bad);
    const okRate = c.ok / verdicts;
    const rainN = c.rain_ok + c.rain_bad;
    const rainOkRate = rainN >= RAIN_LEARN_MIN ? c.rain_ok / rainN : null;
    const profile = { ...p.profile };
    profile.confidence = learnConfidence(profile.confidence, okRate, c.n);
    profile.rainEnjoyment = learnRain(profile.rainEnjoyment, rainOkRate, rainN);
    return { ...p, profile, crowd: { n: c.n, okRate, rainN, rainOkRate } };
  });
  return { ...district, pois };
}
