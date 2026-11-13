import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { orsRoute, orsConfigured } from "@/lib/transport/route";
import { clientIp, getSupabaseUser, rateLimit, tooMany } from "@/lib/ratelimit";

const coordPairSchema = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);
const legsBodySchema = z.object({
  legs: z.array(z.tuple([coordPairSchema, coordPairSchema])).min(1).max(8),
});

/**
 * POST /api/route { legs: [[[lng,lat],[lng,lat]], …] } — exact OpenRouteService walking
 * times for the few displayed hops. Dormant-until-key: returns { available:false } with no
 * ORS_API_KEY, so the UI keeps its road-realistic estimate. Max 8 legs (one plan's hops).
 */
export async function POST(req: NextRequest) {
  if (!orsConfigured()) return NextResponse.json({ available: false });

  // Rate limit per authenticated user when available, or per IP for free-forever anonymous visitors.
  const user = await getSupabaseUser(req);
  const rl = user
    ? rateLimit(`route:user:${user.id}`, 15, 60_000)
    : rateLimit(`route:ip:${clientIp(req)}`, 10, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);

  let raw: unknown;
  try { raw = await req.json(); } catch { /* bad body */ }
  const parsed = legsBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "bad_legs" }, { status: 400 });
  }
  // Concurrent, not sequential: each orsRoute is 8s-capped, so awaiting up to 8 in a
  // loop could stack to ~64s and 504 the whole request. Promise.all keeps it ≤ ~8s.
  const out = await Promise.all(parsed.data.legs.map(([from, to]) => orsRoute(from, to)));
  return NextResponse.json(
    { available: true, legs: out },
    { headers: { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400" } },
  );
}
