import { NextRequest, NextResponse } from "next/server";
import { districtMeta, loadDistrict } from "@/lib/poi/districts";
import { overlayCrowd } from "@/lib/poi/crowd";
import { filterByGroups } from "@/lib/plan/categories";
import { weatherFit, type SlotForecast } from "@/lib/core/weatherFit";
import { isOpenAtISO } from "@/lib/core/openingHours";
import { getForecast } from "@/lib/weather/chain";
import { bkkNow } from "@/lib/bkkNow";
import { TfIdfRecommender } from "@/lib/ai/recommender";

export const runtime = "nodejs";

function bkkIsoNow(): string {
  const b = bkkNow();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${b.getFullYear()}-${p(b.getMonth() + 1)}-${p(b.getDate())}T${p(b.getHours())}:00`;
}

function slotForSkyParam(sky: string, hourISO: string, live?: SlotForecast): SlotForecast {
  if (sky === "rain") return { hourISO, rainProb: 0.8, rainIntensity: 0.55, heatIndex: live?.heatIndex ?? 0.35 };
  if (sky === "storm") return { hourISO, rainProb: 0.92, rainIntensity: 0.9, heatIndex: live?.heatIndex ?? 0.3 };
  if (sky === "cloudy" || sky === "partly") {
    return {
      hourISO,
      rainProb: live?.rainProb ?? 0.25,
      rainIntensity: live?.rainIntensity ?? 0.15,
      heatIndex: live?.heatIndex ?? 0.45,
    };
  }
  if (live) return live;
  return { hourISO, rainProb: 0.1, rainIntensity: 0.05, heatIndex: 0.45 };
}

/**
 * GET /api/recommend
 * Returns top 3 recommended POIs for a district ranked by real weatherFit,
 * opening hours, crowd feedback, and lightweight TF-IDF vibe relevance.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const districtKey = sp.get("district") || "";
  const sky = sp.get("sky") || "clear";
  const vibesStr = sp.get("vibes") || "";
  const vibes = vibesStr ? vibesStr.split(",").map((v) => v.trim()).filter(Boolean) : [];

  if (!districtKey) {
    return NextResponse.json({ error: "District key is required" }, { status: 400 });
  }

  const meta = districtMeta(districtKey);
  if (!meta) {
    return NextResponse.json({ error: "Unknown district" }, { status: 400 });
  }

  try {
    const [districtRaw, forecast] = await Promise.all([
      loadDistrict(meta.key),
      getForecast(meta.lat, meta.lng, 24).catch(() => null),
    ]);
    const district = await overlayCrowd(districtRaw);
    if (!district || !district.pois || district.pois.length === 0) {
      return NextResponse.json({ recommendations: [] });
    }

    const liveFirst = forecast?.hours?.[0];
    const nowIso = liveFirst?.hourISO ?? bkkIsoNow();
    const slot = slotForSkyParam(
      sky,
      nowIso,
      liveFirst
        ? { hourISO: liveFirst.hourISO, rainProb: liveFirst.rainProb, rainIntensity: liveFirst.rainIntensity, heatIndex: liveFirst.heatIndex }
        : undefined,
    );

    const eligibleByVibe = vibes.length ? filterByGroups(district.pois, new Set(vibes)) : district.pois;
    const pool = eligibleByVibe.length > 0 ? eligibleByVibe : district.pois;

    // Lightweight TF-IDF boost on POI names/categories for user vibes (zero large JSON bundle load)
    const tfidfMap = new Map<string, number>();
    if (vibes.length > 0) {
      const recommender = new TfIdfRecommender();
      for (const p of pool) {
        recommender.addDocument(p.id, `${p.name} ${p.category} ${p.nameTh || ""}`);
      }
      recommender.build();
      for (const r of recommender.recommend(vibes.join(" "), pool.length)) {
        tfidfMap.set(r.id, r.score);
      }
    }

    const ranked = pool
      .map((poi) => {
        const openStatus = isOpenAtISO(poi.openingHoursRaw, slot.hourISO);
        if (openStatus === "closed") return null;

        const fitR = weatherFit(poi.profile, slot);
        const openBonus = openStatus === "open" ? 1.1 : 1.0;
        const vibeBonus = 1 + (tfidfMap.get(poi.id) ?? 0) * 0.25;
        const score = Math.min(1, fitR.fit * (0.65 + 0.35 * poi.profile.confidence) * openBonus * vibeBonus);

        return {
          ...poi,
          score,
          openStatus,
          recommendReason: fitR.reason,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.score - a.score);

    // Ensure top 3 have variety across categories when possible
    const picked: typeof ranked = [];
    const usedCats = new Set<string>();
    for (const item of ranked) {
      if (picked.length >= 3) break;
      if (!usedCats.has(item.category)) {
        picked.push(item);
        usedCats.add(item.category);
      }
    }
    for (const item of ranked) {
      if (picked.length >= 3) break;
      if (!picked.includes(item)) picked.push(item);
    }

    // deterministic per (district, sky, vibes) → safe to edge-cache instead of recomputing per render
    return NextResponse.json(
      { recommendations: picked },
      { headers: { "Cache-Control": "public, s-maxage=1800, stale-while-revalidate=3600" } },
    );
  } catch (err) {
    console.error("Failed to generate recommendations:", err);
    return NextResponse.json({ error: "Failed to generate recommendations" }, { status: 500 });
  }
}
