/**
 * buildPlan — ties seed POIs + forecast + weatherFit + planner into a day plan.
 * Spec: projects/arnfa/02-architecture.md
 */

import { weatherFit, finalScore, type PoiProfile, type SlotForecast } from "@/lib/core/weatherFit";
import { planTrip, type Candidate, type PlannerOutput } from "@/lib/core/planner";
import { isOpenAtISO, type OpenStatus } from "@/lib/core/openingHours";
import type { HourlyForecast } from "@/lib/weather/types";
import { skyStateFrom, type SkyState } from "@/lib/core/skyState";
import { haversineKm } from "@/lib/transport/route";
import { planTravelMinutes } from "@/lib/plan/transit";
import { scorePoiForRecommender } from "@/lib/ml/attractionRecommender";
import { parseHourFromISO } from "@/lib/bkkNow";

export type SeedPoi = {
  id: string;
  osmId: number;
  name: string;
  nameTh: string | null;
  lat: number;
  lng: number;
  category: string;
  profile: PoiProfile;
  openingHoursRaw: string | null;
  /** Optional real-detail fields (present once enriched). */
  wikidata?: string | null;
  image?: string | null;
  website?: string | null;
  tags: Record<string, string | undefined>;
  /** Crowd-feedback signal overlaid at request time (the flywheel read-back):
   *  n real weather-verdicts for this POI, okRate = share that said "โอเคตอนนี้",
   *  rainN/rainOkRate = the subset given while it was actually raining (null when
   *  too few rain verdicts exist to trust). */
  crowd?: { n: number; okRate: number; rainN: number; rainOkRate: number | null };
};

export type SeedDistrict = {
  district: string;
  districtTh: string;
  bbox: [number, number, number, number];
  fetchedAt: string;
  count: number;
  pois: SeedPoi[];
};

export type TasteVector = Partial<Record<string, number>>;

export const NEUTRAL_TASTE: TasteVector = {
  cafe: 0.7, restaurant: 0.6, bar: 0.5, park: 0.7, garden: 0.6,
  market: 0.6, mall: 0.4, museum: 0.6, gallery: 0.6, library: 0.5,
  viewpoint: 0.7, playground: 0.3, temple: 0.65, nature: 0.7,
  spa: 0.5, entertainment: 0.55, themepark: 0.55, other: 0.4,
};

// Weather-aware multi-modal travel time (walk when close & fair sky; ride when far/rainy/hot) —
// shared with transit.ts so plan feasibility and UI travel estimates agree.

const toSlot = (f: HourlyForecast): SlotForecast => ({
  hourISO: f.hourISO, rainProb: f.rainProb, rainIntensity: f.rainIntensity, heatIndex: f.heatIndex,
});

export type TrafficIncidentData = {
  lat: number;
  lng: number;
  title: string;
  desc: string;
  titleEn: string;
  descEn: string;
  ml: {
    riskScore: number;
    recommendation: { th: string; en: string };
    diagnostics: { th: string[]; en: string[] };
  };
};

export type PlanOptions = {
  startHourIndex: number;
  budgetMin: number;
  start: { lat: number; lng: number };
  taste?: TasteVector;
  forecastOverride?: HourlyForecast[];
  outdoorPenalty?: number;
  boostedPoiIds?: string[];
  trafficIncidents?: TrafficIncidentData[];
  isMlModelEnabled?: boolean;
};

export type EnrichedStop = {
  poi: SeedPoi;
  arrivalHourISO: string;
  arrivalLabel: string;
  skyState: SkyState;
  tempC: number;
  rainProb: number;
  fit: number;
  reason: string;
  score: number;
  /** Honest open/closed status at arrival (from OSM opening_hours). */
  openStatus: OpenStatus;
  trafficAlert?: {
    riskScore: number;
    recommendation: { th: string; en: string };
    diagnostics: { th: string[]; en: string[] };
  };
  recommendationDetails?: {
    totalScore: number;
    usedMlModel: boolean;
    explanation: {
      matchesInterest: boolean;
      convenientTravel: boolean;
      weatherSuitable: boolean;
      scorePercentInterest: number;
      scorePercentConvenience: number;
      scorePercentWeather: number;
    };
  };
};

export type BuiltPlan = { stops: EnrichedStop[]; totalScore: number; totalMin: number; providerUsed?: string };

const isNightHour = (hourISO: string) => { const h = parseHourFromISO(hourISO); return h < 6 || h >= 19; };
const hourLabel = (hourISO: string) => {
  const m = /T(\d{2}:\d{2})/.exec(hourISO);
  if (m) return m[1];
  const d = new Date(hourISO);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export function buildPlan(district: SeedDistrict, forecast: HourlyForecast[], opts: PlanOptions): BuiltPlan {
  const taste = opts.taste ?? NEUTRAL_TASTE;
  const fc = opts.forecastOverride ?? forecast;
  const slotSizeMin = 60;
  if (!fc.length || !district.pois.length) return { stops: [], totalScore: 0, totalMin: 0 };

  // Safety lever: dangerous PM2.5 / heat scales DOWN outdoor places (0 = no effect
  // for a fully-indoor POI). This is how "block nature routes → indoor" happens —
  // gradually, by score, not a hard cut.
  const envPenalty = Math.min(1, Math.max(0, opts.outdoorPenalty ?? 0));
  const boostedSet = new Set(opts.boostedPoiIds ?? []);
  const maxRelSlots = Math.min(
    Math.max(1, fc.length - opts.startHourIndex),
    Math.ceil(opts.budgetMin / slotSizeMin) + 3,
  );
  const startFc = fc[Math.min(Math.max(opts.startHourIndex, 0), fc.length - 1)];
  const travelWeather = {
    rainProb: startFc.rainProb,
    rainIntensity: startFc.rainIntensity,
    heatIndex: startFc.heatIndex,
    outdoorPenalty: envPenalty,
  };

  const candidates: Candidate[] = district.pois.map((poi) => {
    const envFactor = 1 - envPenalty * poi.profile.outdoorness;
    const isBoosted = boostedSet.has(poi.id);
    const boostFactor = isBoosted ? 15.0 : 1.0;

    // Traffic & Weather ML Proximity Penalty
    let trafficPenalty = 1.0;
    const nearbyIncidents = (opts.trafficIncidents ?? []).filter(
      (inc) => haversineKm(poi.lat, poi.lng, inc.lat, inc.lng) < 0.6
    );
    if (nearbyIncidents.length > 0) {
      const worstIncident = nearbyIncidents.reduce((max, cur) => cur.ml.riskScore > max.ml.riskScore ? cur : max);
      const riskFactor = worstIncident.ml.riskScore / 100;
      trafficPenalty = 1.0 - (riskFactor * 0.85); // reduce score by up to 85%
    }

    const distToStartM = haversineKm(opts.start.lat, opts.start.lng, poi.lat, poi.lng) * 1000;
    const startHopMin = planTravelMinutes(opts.start.lat, opts.start.lng, poi.lat, poi.lng, travelWeather);

    const scoreAtSlot: Record<number, number> = {};
    const openByRel: OpenStatus[] = [];
    for (let rel = 0; rel < maxRelSlots; rel++) {
      const abs = Math.min(Math.max(opts.startHourIndex + rel, 0), fc.length - 1);
      const slotFc = fc[abs];
      const fit = weatherFit(poi.profile, toSlot(slotFc)).fit;
      const openStatus = isOpenAtISO(poi.openingHoursRaw, slotFc.hourISO);
      openByRel.push(openStatus);
      // Prefer places with confirmed opening hours over unknown OSM gaps (never fabricating open status).
      const openTiebreak = openStatus === "open" ? 1.12 : 1.0;

      const coreScore = opts.isMlModelEnabled
        ? scorePoiForRecommender({
            poi,
            taste,
            distanceMeters: distToStartM,
            travelMinutes: startHopMin,
            weatherFitScore: fit,
            isMlModelEnabled: true,
          }).rawScore * (0.5 + 0.5 * poi.profile.confidence)
        : finalScore({
            interest: taste[poi.category] ?? 0.4,
            fit, isOpenAt: 1, reachable: 1, proximityBoost: 1, confidence: poi.profile.confidence,
          });

      scoreAtSlot[rel] = coreScore * openTiebreak * envFactor * boostFactor * trafficPenalty;
    }

    const travelMin: Record<string, number> = {};
    for (const other of district.pois) {
      if (other.id === poi.id) continue;
      travelMin[other.id] = planTravelMinutes(poi.lat, poi.lng, other.lat, other.lng, travelWeather);
    }

    // Honest open/closed per forecast hour — a KNOWN-closed place is hard-gated
    // out of the plan; unknown stays eligible (flagged in UI, not fabricated).
    const isOpenAt = ((rel: number) => {
      const idx = Math.min(Math.max(rel, 0), openByRel.length - 1);
      return openByRel[idx] === "closed" ? 0 : 1;
    }) as Candidate["isOpenAt"];

    return {
      id: poi.id,
      category: poi.category,
      baseScore: scoreAtSlot[0] ?? 0,
      scoreAtSlot,
      travelMin,
      stayMin: stayForCategory(poi.category),
      isOpenAt,
    };
  });

  const startTravelMin: Record<string, number> = {};
  for (const poi of district.pois) {
    startTravelMin[poi.id] = planTravelMinutes(opts.start.lat, opts.start.lng, poi.lat, poi.lng, travelWeather);
  }

  // Dynamic in-route diversity now lives inside planner.ts so backup venues of the
  // same category aren't penalized when the #1 venue is closed or out of reach.
  const planOut: PlannerOutput = planTrip({ candidates, budgetMin: opts.budgetMin, startTravelMin, slotSizeMin });

  const poiById = new Map(district.pois.map((p) => [p.id, p]));
  const stops: EnrichedStop[] = planOut.stops.map((s, i) => {
    const poi = poiById.get(s.id)!;
    const f = fc[Math.min(opts.startHourIndex + s.slotIndex, fc.length - 1)];
    const fitR = weatherFit(poi.profile, toSlot(f));

    // Proximity traffic alert logic
    const nearby = (opts.trafficIncidents ?? []).filter(
      (inc) => haversineKm(poi.lat, poi.lng, inc.lat, inc.lng) < 0.6
    );
    const worst = nearby.length > 0 ? nearby.reduce((max, cur) => cur.ml.riskScore > max.ml.riskScore ? cur : max) : null;
    const trafficAlert = worst ? {
      riskScore: worst.ml.riskScore,
      recommendation: worst.ml.recommendation,
      diagnostics: worst.ml.diagnostics,
    } : undefined;

    // ML/Hybrid attraction recommendation scoring and explainable AI
    const prevLoc = i === 0 ? opts.start : (poiById.get(planOut.stops[i - 1].id) ?? opts.start);
    const distM = haversineKm(prevLoc.lat, prevLoc.lng, poi.lat, poi.lng) * 1000;
    const hopMin = planTravelMinutes(prevLoc.lat, prevLoc.lng, poi.lat, poi.lng, {
      rainProb: f.rainProb,
      rainIntensity: f.rainIntensity,
      heatIndex: f.heatIndex,
      outdoorPenalty: envPenalty,
    });
    const recDetails = scorePoiForRecommender({
      poi,
      taste,
      distanceMeters: distM,
      travelMinutes: hopMin,
      weatherFitScore: fitR.fit,
      isMlModelEnabled: opts.isMlModelEnabled ?? false,
    });

    return {
      poi,
      arrivalHourISO: f.hourISO,
      arrivalLabel: hourLabel(f.hourISO),
      skyState: skyStateFrom({ rainProb: f.rainProb, rainIntensity: f.rainIntensity, cloudCover: f.cloudCover, isNight: isNightHour(f.hourISO) }),
      tempC: f.tempC,
      rainProb: f.rainProb,
      fit: fitR.fit,
      reason: fitR.reason,
      score: s.scoreRealized,
      openStatus: isOpenAtISO(poi.openingHoursRaw, f.hourISO),
      trafficAlert,
      recommendationDetails: recDetails,
    };
  });

  return { stops, totalScore: planOut.totalScore, totalMin: planOut.totalMin };
}

function stayForCategory(cat: string): number {
  switch (cat) {
    case "cafe": return 60;
    case "restaurant": return 75;
    case "bar": return 90;
    case "park": case "garden": return 75;
    case "nature": return 90;
    case "market": return 60;
    case "mall": return 90;
    case "museum": case "gallery": return 75;
    case "temple": return 60;
    case "library": return 60;
    case "spa": return 90;
    case "entertainment": return 90;
    case "themepark": return 120;
    case "viewpoint": return 30;
    default: return 60;
  }
}

export function districtCentroid(d: SeedDistrict): { lat: number; lng: number } {
  const [s, w, n, e] = d.bbox;
  return { lat: (s + n) / 2, lng: (w + e) / 2 };
}
