import { createClient, type SupabaseClient } from "@supabase/supabase-js";

type Bucket = { count: number; reset: number };
const store = new Map<string, Bucket>();

/** Returns { ok:false, retryAfter } when the caller has exceeded `limit` in `windowMs`. */
export function rateLimit(key: string, limit: number, windowMs: number): { ok: boolean; retryAfter: number } {
  const now = Date.now();
  // opportunistic sweep so the Map can't grow unbounded
  if (store.size > 5000) for (const [k, b] of store) if (now > b.reset) store.delete(k);
  const b = store.get(key);
  if (!b || now > b.reset) { store.set(key, { count: 1, reset: now + windowMs }); return { ok: true, retryAfter: 0 }; }
  if (b.count >= limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((b.reset - now) / 1000)) };
  b.count++;
  return { ok: true, retryAfter: 0 };
}

/** Best client IP from the proxy headers. */
export function clientIp(req: Request): string {
  const h = req.headers;
  return (h.get("x-forwarded-for") || "").split(",")[0].trim() || h.get("x-real-ip") || "unknown";
}

/** A 429 with the right headers — `no-store` is mandatory so a CDN never caches+replays the 429. */
export function tooMany(retryAfter: number): Response {
  return new Response(JSON.stringify({ error: "rate_limited", retryAfter }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter), "Cache-Control": "no-store" },
  });
}

// ---------------------------------------------------------
// UPGRADE: Token Verification & Daily/Global Budget Caps
// ---------------------------------------------------------

const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SB_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
let _sbServer: SupabaseClient<Record<string, never>, "arnfa"> | null = null;

function getSupabaseClient() {
  if (!_sbServer && SB_URL && SB_ANON) {
    _sbServer = createClient(SB_URL, SB_ANON, {
      db: { schema: "arnfa" },
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return _sbServer;
}

/** Verify user authentication from request's Authorization header */
export async function getSupabaseUser(req: Request): Promise<{ id: string; email?: string } | null> {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return null;
  const token = authHeader.replace("Bearer ", "").trim();
  if (!token) return null;
  const sb = getSupabaseClient();
  if (!sb) return null;
  try {
    const { data: { user }, error } = await sb.auth.getUser(token);
    if (error || !user) return null;
    return user;
  } catch {
    return null;
  }
}

// Daily limits tracking
type DailyTracker = { count: number; dateString: string };
const dailyStore = new Map<string, DailyTracker>();

// Global daily budget tracker (AI requests)
let globalAiDailyCount = 0;
let globalAiResetDate = "";

function getBkkDateString(): string {
  // Return YYYY-MM-DD in BKK timezone (UTC+7)
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  return d.toISOString().split("T")[0];
}

/** Check if global AI request count stays under limit */
export function checkGlobalAiBudget(maxRequests = 500): boolean {
  const today = getBkkDateString();
  if (globalAiResetDate !== today) {
    globalAiResetDate = today;
    globalAiDailyCount = 0;
  }
  return globalAiDailyCount < maxRequests;
}

/** Increment global AI request count */
export function incrementGlobalAiBudget() {
  const today = getBkkDateString();
  if (globalAiResetDate !== today) {
    globalAiResetDate = today;
    globalAiDailyCount = 0;
  }
  globalAiDailyCount++;
}

/** Check and increment daily request limit for a given key */
export function checkDailyLimit(key: string, limit: number): boolean {
  const today = getBkkDateString();
  // cleanup old dates
  if (dailyStore.size > 5000) {
    for (const [k, d] of dailyStore) {
      if (d.dateString !== today) dailyStore.delete(k);
    }
  }
  const b = dailyStore.get(key);
  if (!b || b.dateString !== today) {
    dailyStore.set(key, { count: 1, dateString: today });
    return true;
  }
  if (b.count >= limit) return false;
  b.count++;
  return true;
}

