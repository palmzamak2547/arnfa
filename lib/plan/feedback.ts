"use client";

import { getSupabase } from "@/lib/supabase/client";
import { CROWD_ENABLED } from "@/lib/poi/crowdEnabled";

/**
 * recordFeedback — the flywheel write. Each "ฟ้าตรงไหม 👍/👎" or accepted swap calls
 * the arnfa.record_feedback RPC, which logs the raw event (private) AND bumps the
 * public per-POI aggregate (arnfa.poi_crowd) atomically — so the read-back + the
 * "เรียนรู้จาก N ครั้ง" chip reflect it immediately. Fire-and-forget; silently no-ops
 * if Supabase isn't configured (localStorage Phase 1 still works). Anonymous for now.
 */
export type FeedbackKind = "weather_ok" | "weather_bad" | "accept_swap" | "dismiss";

export async function recordFeedback(
  poiId: string,
  kind: FeedbackKind,
  opts?: { inRain?: boolean; context?: Record<string, unknown> },
): Promise<void> {
  if (!CROWD_ENABLED) return;
  const sb = getSupabase();
  if (!sb || !poiId) return;
  try {
    await sb.rpc("record_feedback", {
      p_poi_id: poiId,
      p_kind: kind,
      p_in_rain: opts?.inRain ?? false,
      p_context: opts?.context ?? null,
    });
  } catch {
    /* flywheel is best-effort; never surface a DB hiccup to the user */
  }
}

const VOTED_KEY = "arnfa.voted.v1";
const VOTED_MAX = 500; // keep the newest N; one device can't out-shout the crowd forever

type VotedMap = Record<string, "ok" | "bad" | "swap" | "dismiss">;

/** One verdict per device per POI — anti-gaming for the crowd aggregate. v1 counted
 *  every tap, so a single user (or a mis-tap) could tilt a place's profile on its own.
 *  Phase 2 (auth) can relax this to one-verdict-per-account-per-visit. */
function votedMap(): VotedMap {
  try {
    const raw = window.localStorage.getItem(VOTED_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as VotedMap) : {};
  } catch {
    return {};
  }
}

export function hasVoted(poiId: string): boolean {
  return votedMap()[poiId] !== undefined;
}

/** Which way this device last voted for a POI, if ever ("ok"/"bad"/… or null). */
export function votedKind(poiId: string): string | null {
  return votedMap()[poiId] ?? null;
}

function markVoted(poiId: string, kind: FeedbackKind): void {
  try {
    const map = votedMap();
    map[poiId] =
      kind === "weather_ok" ? "ok" : kind === "weather_bad" ? "bad" : kind === "accept_swap" ? "swap" : "dismiss";
    // keep only the newest N verdicts
    const ids = Object.keys(map);
    if (ids.length > VOTED_MAX) for (const id of ids.slice(0, ids.length - VOTED_MAX)) delete map[id];
    window.localStorage.setItem(VOTED_KEY, JSON.stringify(map));
  } catch {
    /* private mode / storage disabled — the write still goes through (server-side guard is Phase 2) */
  }
}

/**
 * castFeedback — the guarded write used by UI surfaces. Returns true when this
 * device's verdict was actually sent (false when it already voted, so the caller
 * can show the "you voted" state without pretending a second event landed).
 */
export async function castFeedback(
  poiId: string,
  kind: FeedbackKind,
  opts?: { inRain?: boolean; context?: Record<string, unknown> },
): Promise<boolean> {
  if (!poiId || hasVoted(poiId)) return false;
  markVoted(poiId, kind);
  await recordFeedback(poiId, kind, opts);
  return true;
}
