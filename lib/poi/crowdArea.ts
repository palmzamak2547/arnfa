import { getServerSupabase } from "@/lib/supabase/server";
import { CROWD_ENABLED } from "@/lib/poi/crowdEnabled";
import { areaOfPoi } from "@/lib/poi/crowdIndex";
import type { CrowdRow } from "@/lib/poi/crowdApply";

/**
 * crowdRows — the SERVER half of the flywheel read-back, shared by /plan (via
 * lib/poi/crowd.ts), /where, /api/best-days and the home page's live pick.
 *
 * No rows / no Supabase / flag off → null, and every caller keeps its documented
 * behaviour ("มีน้อยดีว่าไม่มี" — the plan/ranking works on seeds alone).
 */
export async function getCrowdRows(): Promise<CrowdRow[] | null> {
  if (!CROWD_ENABLED) return null;
  const sb = getServerSupabase();
  if (!sb) return null;
  try {
    // an optional signal: one try. The client otherwise waits 1 + 2 + 4 s when the host is gone, and the home page waited with it
    const { data, error } = await sb.from("poi_crowd").select("poi_id, n, ok, bad, rain_ok, rain_bad").retry(false).abortSignal(AbortSignal.timeout(1500));
    if (error) return null;
    return (data ?? []) as CrowdRow[];
  } catch {
    return null;
  }
}

/** Area-level crowd signal: the fold-up of poi_crowd rows belonging to one area.
 *  okRate/rainOkRate/a rainN are aggregated the same way a single POI's are, so an
 *  area number means exactly what a stop's number means. */
export type AreaCrowd = { n: number; okRate: number; rainN: number; rainOkRate: number | null };

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Aggregate per-POI crowd rows into a per-area signal — PURE (index is in-memory).
 * Areas with no votes are simply absent from the map, so callers can't mistake
 * "zero" for "unmeasured".
 */
export function areaCrowdMap(rows: CrowdRow[] | null | undefined): Map<string, AreaCrowd> {
  const out = new Map<string, AreaCrowd>();
  if (!rows?.length) return out;
  // raw tallies first (an accumulator, not the public shape), then one pass to rates
  const raw = new Map<string, { n: number; ok: number; bad: number; rainOk: number; rainBad: number }>();
  for (const r of rows) {
    const area = areaOfPoi(r.poi_id);
    if (!area) continue; // a voted POI outside the catalog (or a renamed area) — skip, never guess
    const acc = raw.get(area) ?? { n: 0, ok: 0, bad: 0, rainOk: 0, rainBad: 0 };
    acc.n += r.n;
    acc.ok += r.ok;
    acc.bad += r.bad;
    acc.rainOk += r.rain_ok;
    acc.rainBad += r.rain_bad;
    raw.set(area, acc);
  }
  for (const [area, acc] of raw) {
    const verdicts = Math.max(1, acc.ok + acc.bad);
    const rainN = acc.rainOk + acc.rainBad;
    out.set(area, {
      n: acc.n,
      okRate: clamp01(acc.ok / verdicts),
      rainN,
      rainOkRate: rainN >= 2 ? clamp01(acc.rainOk / rainN) : null,
    });
  }
  return out;
}

/**
 * Fetch + aggregate in one call — what the area-ranking surfaces want. null when
 * the flywheel is off, so callers can distinguish "no signal" from "zero signal".
 */
export async function getAreaCrowd(): Promise<Map<string, AreaCrowd> | null> {
  const rows = await getCrowdRows();
  if (!rows) return null;
  const map = areaCrowdMap(rows);
  return map.size ? map : null;
}
