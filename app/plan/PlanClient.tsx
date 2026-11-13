"use client";

import { Fragment, Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useLang } from "@/lib/i18n/useLang";
import { Masthead } from "@/components/Masthead";
import { SiteFooter } from "@/components/SiteFooter";
import { clsx } from "clsx";
import { bkkNow, parseHourFromISO } from "@/lib/bkkNow";
import {
  buildPlan,
  NEUTRAL_TASTE,
  type SeedDistrict,
  type BuiltPlan,
  type TasteVector,
  type TrafficIncidentData,
} from "@/lib/plan/buildPlan";
import { selectTravelMode, type TravelerProfile } from "@/lib/ml/travelModeChoice";
import { DISTRICT_KEYS, districtMeta, loadDistrict, resolveDistrictKey } from "@/lib/poi/districts";
import type { HourlyForecast } from "@/lib/weather/types";
import { skyStateFrom, type SkyState } from "@/lib/core/skyState";
import { weatherFit } from "@/lib/core/weatherFit";
import { isOpenAtISO } from "@/lib/core/openingHours";
import { injectRainAt } from "@/lib/plan/rainInject";
import { decodePlanState, encodePlanState, DEFAULT_PLAN_STATE } from "@/lib/plan/shareState";
import { availableDays, startIndexForDay } from "@/lib/plan/days";
import { scoreDays, pickBestWorst } from "@/lib/core/dayScores";
import { loadTaste } from "@/lib/plan/taste";
import { castFeedback } from "@/lib/plan/feedback";
import { applyCrowdRows, type CrowdRow } from "@/lib/poi/crowdApply";
import { CROWD_ENABLED } from "@/lib/poi/crowdEnabled";
import { getSupabase } from "@/lib/supabase/client";
import { StopFeedback } from "@/components/StopFeedback";
import { filterByGroups, availableGroups } from "@/lib/plan/categories";
import { categoryLabel } from "@/lib/plan/categoryLabel";
import { CategoryFilter } from "@/components/CategoryFilter";
import { dayAdvisory } from "@/lib/core/advisory";
import type { AirReading } from "@/lib/air/air4thai";
import { fetchActiveDeals, dealMatchesWeather, type Deal } from "@/lib/deals/deals";
import { TodayAdvisory } from "@/components/TodayAdvisory";
import { MerchantCTA } from "@/components/MerchantCTA";
import { BmaGreenSpaces } from "@/components/BmaGreenSpaces";
import { CoolingNearby } from "@/components/CoolingNearby";
import { SkyTimeline } from "@/components/SkyTimeline";
import { TransitNearby } from "@/components/TransitNearby";
import { RestAreasNearby } from "@/components/RestAreasNearby";
import { CityReports } from "@/components/CityReports";
import { GoThere } from "@/components/GoThere";
import { SkyAround } from "@/components/SkyAround";
import { LiveCompanion } from "@/components/LiveCompanion";
import { SkyChip } from "@/components/SkyChip";
import { SwapCard } from "@/components/SwapCard";
import { haversineKm, walkMinutes } from "@/lib/transport/route";
import { PlanSkeleton } from "@/components/PlanSkeleton";
import { AirChip } from "@/components/AirChip";
import { PoiPhoto } from "@/components/PoiPhoto";
import { mapsPoiUrl, mapsTripUrl } from "@/lib/poi/photo";
import { ShareButton } from "@/components/ShareButton";
import { TasteQuiz } from "@/components/TasteQuiz";
import { AreaHighlights } from "@/components/AreaHighlights";
import { SatelliteHaze } from "@/components/SatelliteHaze";
import { BeachConditions } from "@/components/BeachConditions";
import { hopEstimate, hopLabel, routedHopLabel } from "@/lib/plan/transit";
import { useAuth } from "@/lib/auth/useAuth";
import { saveTrip, loadCloudTaste, saveCloudTaste } from "@/lib/plan/trips";
import { DistrictPicker } from "@/components/DistrictPicker";
import { MlRecommendations } from "@/components/MlRecommendations";
import { FigmaAddPlaces } from "@/components/FigmaAddPlaces";
import { WeatherGeoFence } from "@/components/WeatherGeoFence";
import { BudgetTracker } from "@/components/BudgetTracker";

const PlanMap = dynamic(() => import("@/components/PlanMap").then((m) => m.PlanMap), {
  ssr: false,
  loading: () => <div className="h-full w-full rounded-3xl border border-hairline bg-surface/60 animate-pulse" />,
});

const BUDGETS = [
  { th: "แวบเดียว", en: "Quick", min: 150 },
  { th: "ครึ่งวัน", en: "Half day", min: 240 },
  { th: "เต็มวัน", en: "Full day", min: 420 },
];

function PlanInner() {
  // SSR + first paint = Thai (hydration-safe); flips to the chosen language after
  // global hydration, with no flash on client navigation. See lib/i18n/useLang.
  const { en, lang } = useLang();
  // Start from defaults so SSR and the first client render MATCH (no hydration
  // mismatch). The URL is read in an effect after mount and applied below.
  const [districtKey, setDistrictKey] = useState(DEFAULT_PLAN_STATE.district);
  const [budgetMin, setBudgetMin] = useState(DEFAULT_PLAN_STATE.budgetMin);
  const [dayOffset, setDayOffset] = useState(DEFAULT_PLAN_STATE.day);
  const [urlApplied, setUrlApplied] = useState(false);
  const [sharedLinkId, setSharedLinkId] = useState<string | null>(null);

  useEffect(() => {
    const rawQ = window.location.search.slice(1);
    const p = new URLSearchParams(rawQ);
    const rawDistrict = p.get("y");
    if (rawDistrict) p.set("y", resolveDistrictKey(rawDistrict));
    const s = decodePlanState(p.toString(), DISTRICT_KEYS);
    setDistrictKey(s.district);
    setBudgetMin(s.budgetMin);
    setDayOffset(s.day);
    setUrlApplied(true);

    const sid = p.get("sid");
    if (sid) setSharedLinkId(sid);
  }, []);
  const [forecast, setForecast] = useState<HourlyForecast[] | null>(null);
  const [provider, setProvider] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rainSlot, setRainSlot] = useState<number | null>(null);
  const [taste, setTaste] = useState<TasteVector | null>(null);
  const [quizOpen, setQuizOpen] = useState(false);
  const { user } = useAuth();
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [boostedPoiIds, setBoostedPoiIds] = useState<Set<string>>(new Set());
  const [trafficIncidents, setTrafficIncidents] = useState<TrafficIncidentData[]>([]);
  const [travelerForm, setTravelerForm] = useState({ age: 30, female: 0, license: 1, car: 0 });
  const [mlModes, setMlModes] = useState<Record<number, string>>({});
  const [mlModesLoading, setMlModesLoading] = useState(false);
  const [isMlModelEnabled, setIsMlModelEnabled] = useState(false);

  // Fetch live traffic incidents
  useEffect(() => {
    let cancelled = false;
    fetch("/api/traffic-ml")
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => {
        if (!cancelled && Array.isArray(d.incidents)) {
          setTrafficIncidents(d.incidents);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Reset boosted POIs when switching districts to prevent layout errors
  useEffect(() => {
    setBoostedPoiIds(new Set());
  }, [districtKey]);

  function handleToggleBoost(id: string) {
    setBoostedPoiIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  // District POIs load lazily (one chunk per district) so the bundle stays small
  // across all of Bangkok. Centre comes from the registry metadata (mean of the
  // district's POIs) and is available synchronously, so the forecast can fetch
  // immediately while the POI list streams in.
  const [districtData, setDistrictData] = useState<SeedDistrict | null>(null);
  const meta = districtMeta(districtKey);
  const districtTh = meta?.th ?? "";
  const districtEn = meta?.en ? meta.en.charAt(0).toUpperCase() + meta.en.slice(1) : "";
  const center = useMemo(() => ({ lat: meta?.lat ?? 13.7402, lng: meta?.lng ?? 100.5731 }), [meta?.lat, meta?.lng]);

  useEffect(() => {
    let cancelled = false;
    setDistrictData(null);
    loadDistrict(districtKey)
      .then((d) => { if (!cancelled) setDistrictData(d); })
      .catch(() => { if (!cancelled) setError("โหลดข้อมูลย่านไม่ได้ ลองใหม่นะ"); });
    return () => { cancelled = true; };
  }, [districtKey]);

  // Flywheel READ-BACK: pull the crowd aggregate (arnfa.poi_crowd, public read) for
  // this area's POIs, so the plan ranks on crowd-refined profiles and each stop can
  // show "เรียนรู้จาก N ครั้ง". Best-effort — no rows / no Supabase = seed profiles.
  const [crowdRows, setCrowdRows] = useState<CrowdRow[] | null>(null);
  useEffect(() => {
    if (!CROWD_ENABLED) return;
    let cancelled = false;
    setCrowdRows(null);
    if (!districtData) return;
    const sb = getSupabase();
    if (!sb) return;
    const ids = districtData.pois.map((p) => p.id);
    void sb.from("poi_crowd").select("poi_id, n, ok, bad, rain_ok, rain_bad").in("poi_id", ids)
      .then((res: { data: CrowdRow[] | null }) => { if (!cancelled) setCrowdRows(res.data ?? null); });
    return () => { cancelled = true; };
  }, [districtData]);

  // Real Air4Thai reading for this area — drives BOTH the chip and the day advisory
  // (and, when PM2.5 is unhealthy, the planner's outdoor penalty). One fetch.
  const [air, setAir] = useState<AirReading | null>(null);
  useEffect(() => {
    let cancelled = false;
    setAir(null);
    fetch(`/api/air?lat=${center.lat}&lng=${center.lng}`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => { if (!cancelled) setAir(d); })
      .catch(() => { if (!cancelled) setAir(null); });
    return () => { cancelled = true; };
  }, [center.lat, center.lng]);

  // Real merchant deals (arnfa.deal) — keyed by POI id. Empty today; a chip shows
  // only when a real, weather-matching deal exists. Never fabricated.
  const [deals, setDeals] = useState<Map<string, Deal>>(new Map());
  useEffect(() => {
    let cancelled = false;
    fetchActiveDeals().then((m) => { if (!cancelled) setDeals(m); });
    return () => { cancelled = true; };
  }, []);

  // "อยากเที่ยวแนวไหน" — hard category-group filter the user controls.
  const [catGroups, setCatGroups] = useState<Set<string>>(new Set());
  const groupsHere = useMemo(() => availableGroups(districtData?.pois ?? []), [districtData]);
  // drop any selected group the new area doesn't have (keeps the filter honest)
  useEffect(() => {
    setCatGroups((prev) => {
      const next = new Set([...prev].filter((g) => groupsHere.has(g)));
      return next.size === prev.size ? prev : next;
    });
  }, [groupsHere]);
  const planDistrict = useMemo(() => {
    if (!districtData) return null;
    const pois = filterByGroups(districtData.pois, catGroups);
    // overlay crowd feedback so the engine ranks on refined profiles (the moat)
    return applyCrowdRows({ ...districtData, pois }, crowdRows);
  }, [districtData, catGroups, crowdRows]);

  // Load saved taste once; if none and the user hasn't dismissed, offer the quiz.
  useEffect(() => {
    const saved = loadTaste();
    if (saved) setTaste(saved);
    else if (typeof localStorage !== "undefined" && !localStorage.getItem("arnfa.taste.skipped")) {
      setQuizOpen(true);
    }
  }, []);

  // When signed in, the cloud taste wins (syncs across devices); close the quiz.
  useEffect(() => {
    if (!user) return;
    loadCloudTaste().then((v) => { if (v && Object.keys(v).length) { setTaste(v); setQuizOpen(false); } });
  }, [user]);

  async function doSave() {
    if (!user || !activePlan || activePlan.stops.length === 0) return;
    setSaveState("saving");
    const title = `${districtTh}${dayOffset ? ` ${days.find((d) => d.offset === dayOffset)?.th ?? ""}` : ""}`;
    const stops = activePlan.stops.map((s) => ({ poiId: s.poi.id, slotIso: s.arrivalHourISO, score: s.score }));
    const id = await saveTrip(user.id, districtKey, budgetMin, dayOffset, title, stops);
    setSaveState(id ? "saved" : "idle");
  }
  // re-arm the Save button whenever the plan inputs change
  useEffect(() => { setSaveState("idle"); }, [districtKey, budgetMin, dayOffset, rainSlot]);

  // Fetch forecast for the district centroid.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setRainSlot(null);
    fetch(`/api/forecast?lat=${center.lat}&lng=${center.lng}&hours=168`)
      .then((r) => { if (!r.ok) throw new Error(`forecast ${r.status}`); return r.json(); })
      .then((data) => { if (!cancelled) { setForecast(data.hours); setProvider(data.providerUsed ?? ""); } })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [districtKey, center.lat, center.lng]);

  // Keep the URL in sync (shareable, back-button friendly) — replaceState, no reload.
  // Wait until the initial URL has been applied so we don't clobber ?y=... with defaults.
  useEffect(() => {
    if (typeof window === "undefined" || !urlApplied) return;
    const qs = encodePlanState({ district: districtKey, budgetMin, rain: rainSlot !== null, day: dayOffset });
    window.history.replaceState(null, "", `${window.location.pathname}?${qs}`);
  }, [districtKey, budgetMin, rainSlot, dayOffset, urlApplied]);

  // Which days the forecast covers (today..+6) and the start-hour index for the
  // chosen day — so you can plan "this weekend", not just today.
  const days = useMemo(() => (forecast ? availableDays(forecast, bkkNow()) : []), [forecast]);
  // "ไปวันไหนดี" — score each day's sky from the loaded forecast (no extra fetch) so the
  // selector can flag the best + worst day this week and dot each day by its sky.
  const dayScores = useMemo(() => (forecast ? scoreDays(forecast, bkkNow()) : []), [forecast]);
  const dayVerdictByOffset = useMemo(() => new Map(dayScores.map((d) => [d.offset, d.verdict])), [dayScores]);
  const { best: bestDay, worst: worstDay } = useMemo(() => pickBestWorst(dayScores), [dayScores]);
  const startHourIndex = useMemo(
    () => (forecast ? startIndexForDay(forecast, dayOffset, bkkNow()) : 0),
    [forecast, dayOffset],
  );

  // "เตรียมตัววันนี้" — outfit + packing + safety, from the trip-window forecast +
  // real PM2.5. Its outdoorPenalty is the safety lever fed to the planner below.
  const advisory = useMemo(() => {
    if (!forecast) return null;
    const window = forecast.slice(startHourIndex, startHourIndex + Math.ceil(budgetMin / 60) + 1);
    return dayAdvisory(window.length ? window : forecast, air ? { pm25: air.pm25, level: air.level } : null);
  }, [forecast, startHourIndex, budgetMin, air]);
  const outdoorPenalty = advisory?.outdoorPenalty ?? 0;

  const basePlan: BuiltPlan | null = useMemo(() => {
    if (!forecast || !planDistrict) return null;
    return buildPlan(planDistrict, forecast, { startHourIndex, budgetMin, start: center, taste: taste ?? undefined, outdoorPenalty, boostedPoiIds: Array.from(boostedPoiIds), trafficIncidents, isMlModelEnabled });
  }, [planDistrict, forecast, startHourIndex, budgetMin, center, taste, outdoorPenalty, boostedPoiIds, trafficIncidents, isMlModelEnabled]);

  const rainedPlan: BuiltPlan | null = useMemo(() => {
    if (!forecast || !planDistrict || rainSlot === null) return null;
    return buildPlan(planDistrict, forecast, { startHourIndex, budgetMin, start: center, taste: taste ?? undefined, outdoorPenalty, forecastOverride: injectRainAt(forecast, rainSlot, 2), boostedPoiIds: Array.from(boostedPoiIds), trafficIncidents, isMlModelEnabled });
  }, [planDistrict, forecast, rainSlot, startHourIndex, budgetMin, center, taste, outdoorPenalty, boostedPoiIds, trafficIncidents, isMlModelEnabled]);

  const activePlan = rainedPlan ?? basePlan;

  // current sky at the trip's start hour — HourlyForecast has no `.sky`, it's a derived state
  const nowSky: SkyState = useMemo(() => {
    const f = forecast?.[startHourIndex];
    if (!f) return "clear";
    const h = parseHourFromISO(f.hourISO);
    return skyStateFrom({ rainProb: f.rainProb, rainIntensity: f.rainIntensity, cloudCover: f.cloudCover, isNight: h < 6 || h >= 19 });
  }, [forecast, startHourIndex]);

  // Upgrade the displayed hops to EXACT OpenRouteService routing times when an ORS key is
  // configured (dormant otherwise — the weather-aware estimate stays). Works for anonymous visitors
  // as well as signed-in users via IP/user rate limits on /api/route.
  const [routedHops, setRoutedHops] = useState<Record<number, { minutes: number; meters: number }>>({});
  useEffect(() => {
    setRoutedHops({});
    const stops = activePlan?.stops ?? [];
    if (stops.length < 2) return;
    let cancelled = false;
    const legs = stops.slice(1).map((s, i) => [[stops[i].poi.lng, stops[i].poi.lat], [s.poi.lng, s.poi.lat]]);

    const fetchRoutes = async () => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const sb = getSupabase();
      if (sb) {
        try {
          const { data } = await sb.auth.getSession();
          const token = data.session?.access_token;
          if (token) headers["Authorization"] = `Bearer ${token}`;
        } catch {
          // Continue anonymously if auth lookup fails
        }
      }
      if (cancelled) return;
      const res = await fetch("/api/route", {
        method: "POST",
        headers,
        body: JSON.stringify({ legs }),
      });
      if (!res.ok) return;
      const d = await res.json();
      if (cancelled || !d?.available) return;
      const map: Record<number, { minutes: number; meters: number }> = {};
      (d.legs ?? []).forEach((leg: { minutes: number; meters: number } | null, i: number) => { if (leg) map[i + 1] = leg; });
      setRoutedHops(map);
    };

    fetchRoutes().catch(() => {});

    return () => { cancelled = true; };
  }, [activePlan]);
  // Async ML Travel Mode Choice Integration
  useEffect(() => {
    const stops = activePlan?.stops ?? [];
    if (stops.length < 2) return;
    let cancelled = false;
    setMlModesLoading(true);

    const fetches = stops.slice(1).map((stop, i) => {
      const prev = stops[i];
      const meters = routedHops[i + 1] ? routedHops[i + 1].meters : (hopEstimate(prev.poi.lat, prev.poi.lng, stop.poi.lat, stop.poi.lng).km * 1000);
      const date = new Date(stop.arrivalHourISO);
      const jsDay = date.getDay();
      const modelDay = jsDay === 0 ? 7 : jsDay; // 1 (Mon) - 7 (Sun)
      const departureHour = date.getHours() + (date.getMinutes() / 60);

      const payload = {
        distance: meters,
        female: travelerForm.female,
        age: travelerForm.age,
        driving_license: travelerForm.license,
        car_ownership: travelerForm.car,
        transit_cost: meters * 0.005,
        driving_cost: meters * 0.002,
        start_time: departureHour,
        day_of_week: modelDay,
        purpose: "HBO"
      };

      return fetch("/api/travel-mode-choice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
      .then(r => r.json())
      .then(data => {
        if (!data.predictions) return null;
        const modelOutput = data.predictions.xgb || data.predictions.rf || data.predictions.dnn;
        if (!modelOutput) return null;
        let bestMode = "walk";
        let maxP = -1;
        for (const [m, p] of Object.entries(modelOutput)) {
          if ((p as number) > maxP) { maxP = (p as number); bestMode = m; }
        }
        return { index: i + 1, bestMode };
      }).catch(() => null);
    });

    Promise.all(fetches).then(results => {
      if (cancelled) return;
      const modes: Record<number, string> = {};
      results.forEach(r => { if (r) modes[r.index] = r.bestMode; });
      setMlModes(modes);
      setMlModesLoading(false);
    });

    return () => { cancelled = true; };
  }, [activePlan, routedHops, travelerForm]);


  const swap = useMemo(() => {
    if (!basePlan || !rainedPlan) return null;
    // Primary: the planner genuinely reordered — a stop dropped, a new one added.
    const baseIds = new Set(basePlan.stops.map((s) => s.poi.id));
    const rainedIds = new Set(rainedPlan.stops.map((s) => s.poi.id));
    const dropped = basePlan.stops.find((s) => !rainedIds.has(s.poi.id));
    const added = rainedPlan.stops.find((s) => !baseIds.has(s.poi.id));
    if (dropped && added) return { dropped, added };

    // Fallback when rainedPlan kept the same stops: find the most-exposed stop and score
    // open indoor replacements by weatherFit on the rained slot, taste, and proximity.
    if (basePlan.stops.length === 0) return null;
    let exposed = basePlan.stops[0];
    for (const s of basePlan.stops) if (s.poi.profile.outdoorness > exposed.poi.profile.outdoorness) exposed = s;
    if (exposed.poi.profile.outdoorness < 0.3) return null;

    const rainedForecast = forecast && rainSlot !== null ? injectRainAt(forecast, rainSlot, 2) : forecast;
    const rainHourForecast =
      rainedForecast?.find((f) => f.hourISO === exposed.arrivalHourISO) ??
      forecast?.find((f) => f.hourISO === exposed.arrivalHourISO) ??
      (rainSlot !== null ? rainedForecast?.[rainSlot] : undefined);
    const slotForecast = rainHourForecast
      ? {
          hourISO: rainHourForecast.hourISO,
          rainProb: rainHourForecast.rainProb,
          rainIntensity: rainHourForecast.rainIntensity,
          heatIndex: rainHourForecast.heatIndex,
        }
      : {
          hourISO: exposed.arrivalHourISO,
          rainProb: 0.9,
          rainIntensity: 0.85,
          heatIndex: exposed.tempC,
        };

    const onPlan = new Set(basePlan.stops.map((s) => s.poi.id));
    const activeTaste = taste ?? NEUTRAL_TASTE;
    let best: {
      poi: (typeof exposed)["poi"];
      wf: ReturnType<typeof weatherFit>;
      openStatus: ReturnType<typeof isOpenAtISO>;
      score: number;
    } | null = null;

    for (const p of planDistrict?.pois ?? []) {
      if (onPlan.has(p.id)) continue;
      const openStatus = isOpenAtISO(p.openingHoursRaw, exposed.arrivalHourISO);
      if (openStatus === "closed") continue;
      const wf = weatherFit(p.profile, slotForecast);
      const tasteScore = activeTaste[p.category] ?? 0.5;
      const distKm = haversineKm(exposed.poi.lat, exposed.poi.lng, p.lat, p.lng);
      const prox = 1 / (1 + distKm * 0.45);
      const openBoost = openStatus === "open" ? 1.12 : 1;
      const score = wf.fit * tasteScore * prox * openBoost * p.profile.confidence;
      if (!best || score > best.score) {
        best = { poi: p, wf, openStatus, score };
      }
    }

    if (!best) return null;
    const h = parseHourFromISO(slotForecast.hourISO);
    const skyState = skyStateFrom({
      rainProb: slotForecast.rainProb,
      rainIntensity: slotForecast.rainIntensity,
      cloudCover: rainHourForecast?.cloudCover ?? 0.9,
      isNight: h < 6 || h >= 19,
    });
    return {
      dropped: exposed,
      added: {
        ...exposed,
        poi: best.poi,
        skyState,
        tempC: Math.round(rainHourForecast?.tempC ?? exposed.tempC),
        rainProb: Math.round(slotForecast.rainProb * 100),
        fit: best.wf.fit,
        reason: best.wf.reason,
        score: best.score,
        openStatus: best.openStatus,
      },
    };
  }, [basePlan, rainedPlan, planDistrict, forecast, rainSlot, taste]);

  const rainTargetSlot = useMemo(() => {
    if (!basePlan || basePlan.stops.length === 0) return null;
    let best = basePlan.stops[0];
    for (const s of basePlan.stops) if (s.poi.profile.outdoorness > best.poi.profile.outdoorness) best = s;
    const idx = forecast?.findIndex((f) => f.hourISO === best.arrivalHourISO) ?? -1;
    return idx >= 0 ? idx : null;
  }, [basePlan, forecast]);

  const shareUrl = useMemo(
    () => `/plan?${encodePlanState({ district: districtKey, budgetMin, rain: rainSlot !== null, day: dayOffset })}`,
    [districtKey, budgetMin, rainSlot, dayOffset],
  );

  function finishQuiz(v: TasteVector) {
    setTaste(v);
    setQuizOpen(false);
    if (user) saveCloudTaste(user.id, v); // sync taste to the account
  }
  function skipQuiz() {
    setQuizOpen(false);
    try { localStorage.setItem("arnfa.taste.skipped", "1"); } catch { /* ignore */ }
  }

  return (
    <main className="relative z-10 min-h-screen">
      <Masthead />

      {/* Controls */}
      <section className="arnfa-grid">
        <div className="col-content">
          <h1 className="font-thai-serif fs-h2 font-light text-ink mb-2 text-balance">
            {lang === "zh" ? "规划行程" : en ? "Plan a trip" : "วางแผนทริป"} — <span className="italic text-ink-muted">{en ? districtEn : districtTh}</span>
          </h1>
          <div className="flex items-center gap-3 mb-7">
            <AirChip lat={center.lat} lng={center.lng} reading={air} />
            {provider && <span className="hidden font-thai text-xs text-ink-faint sm:inline">{en ? `sky via ${provider}` : `ฟ้าจาก ${provider}`}</span>}
            {!taste && !quizOpen && (
              <button type="button" onClick={() => setQuizOpen(true)} className="font-thai text-sm text-rain hover:underline min-h-[44px]">
                {en ? "Tune to your taste →" : "ปรับให้ตรงใจ →"}
              </button>
            )}
            {taste && (
              <span className="font-thai text-xs text-ink-faint">{en ? "tuned to your taste" : "ปรับตามรสนิยมคุณแล้ว"}</span>
            )}
          </div>

          {quizOpen && (
            <div className="mb-8 max-w-2xl">
              <TasteQuiz onDone={finishQuiz} onSkip={skipQuiz} />
            </div>
          )}

          <div className="flex flex-wrap gap-x-8 gap-y-5">
            <div>
              <p className="font-thai text-xs uppercase tracking-wider text-ink-faint mb-2">{lang === "zh" ? "区域" : en ? "Area" : "ย่าน"}</p>
              <DistrictPicker value={districtKey} onChange={setDistrictKey} />
            </div>
            <div>
              <p className="font-thai text-xs uppercase tracking-wider text-ink-faint mb-2">{lang === "zh" ? "时间" : en ? "Time" : "เวลา"}</p>
              <div className="flex gap-2">
                {BUDGETS.map((b) => (
                  <button key={b.min} type="button" onClick={() => setBudgetMin(b.min)}
                    className={clsx("font-thai rounded-full px-4 py-2 text-sm transition-colors duration-[var(--dur-fast)] min-h-[44px]", b.min === budgetMin ? "bg-ink text-paper" : "border border-hairline text-ink hover:bg-surface")}>
                    {en ? b.en : b.th}
                  </button>
                ))}
              </div>
            </div>
            {days.length > 1 && (
              <div>
                <p className="font-thai text-xs uppercase tracking-wider text-ink-faint mb-2">{lang === "zh" ? "日期" : en ? "Day" : "วัน"}</p>
                {bestDay && worstDay && (
                  <button type="button" onClick={() => setDayOffset(bestDay.offset)}
                    className="font-thai mb-2.5 inline-flex items-center gap-2 rounded-full border border-success/40 bg-success/[0.07] px-3.5 py-1.5 text-xs text-ink-muted transition-colors hover:bg-success/[0.12]">
                    <span aria-hidden>💡</span>
                    {en
                      ? <>Best sky this week: <span className="font-medium text-ink">{days.find((d) => d.offset === bestDay.offset)?.en}</span> — avoid {days.find((d) => d.offset === worstDay.offset)?.en}</>
                      : <>ฟ้าดีสุดสัปดาห์นี้ <span className="font-medium text-ink">{days.find((d) => d.offset === bestDay.offset)?.th}</span> — เลี่ยง {days.find((d) => d.offset === worstDay.offset)?.th}</>}
                  </button>
                )}
                <div className="flex flex-wrap gap-2">
                  {days.map((d) => {
                    const v = dayVerdictByOffset.get(d.offset);
                    const dot = v ? ({ clearish: "var(--arnfa-success)", ok: "var(--arnfa-accent-sun)", closing: "var(--arnfa-accent-rain)", poor: "var(--arnfa-accent-indoor-warm)" } as Record<string, string>)[v] : null;
                    return (
                      <button key={d.offset} type="button" onClick={() => setDayOffset(d.offset)}
                        className={clsx("font-thai inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm transition-colors duration-[var(--dur-fast)] min-h-[44px]", d.offset === dayOffset ? "bg-ink text-paper" : "border border-hairline text-ink hover:bg-surface")}>
                        {dot && <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: dot }} aria-hidden />}
                        {en ? d.en : d.th}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div>
              <p className="font-thai text-xs uppercase tracking-wider text-ink-faint mb-2">{en ? "Traveler Demographics (ML)" : "ข้อมูลผู้เดินทาง (ML)"}</p>
              <div className="flex flex-col gap-3 font-thai text-sm text-ink bg-surface border border-hairline p-4 rounded-2xl shadow-sm">
                <div className="flex items-center justify-between">
                  <label>{en ? "Age:" : "อายุ:"} <span className="text-ink-muted">{travelerForm.age}</span></label>
                  <input type="range" min="15" max="80" value={travelerForm.age} onChange={e => setTravelerForm(prev => ({...prev, age: Number(e.target.value)}))} className="w-1/2 accent-ink cursor-pointer" />
                </div>
                <div className="flex items-center justify-between">
                  <label>{en ? "Gender:" : "เพศ:"}</label>
                  <select value={travelerForm.female} onChange={e => setTravelerForm(prev => ({...prev, female: Number(e.target.value)}))} className="bg-paper border border-hairline rounded-md px-2 py-1 outline-none text-xs cursor-pointer">
                    <option value={0}>{en ? "Male" : "ชาย"}</option>
                    <option value={1}>{en ? "Female" : "หญิง"}</option>
                  </select>
                </div>
                <div className="flex items-center justify-between">
                  <label>{en ? "Driving License:" : "ใบอนุญาตขับขี่:"}</label>
                  <input type="checkbox" checked={travelerForm.license === 1} onChange={e => setTravelerForm(prev => ({...prev, license: e.target.checked ? 1 : 0}))} className="accent-ink w-4 h-4 cursor-pointer" />
                </div>
                <div className="flex items-center justify-between">
                  <label>{en ? "Car Ownership:" : "มีรถส่วนตัว:"}</label>
                  <input type="checkbox" checked={travelerForm.car === 1} onChange={e => setTravelerForm(prev => ({...prev, car: e.target.checked ? 1 : 0}))} className="accent-ink w-4 h-4 cursor-pointer" />
                </div>
              </div>
            </div>
            <div>
              <p className="font-thai text-xs uppercase tracking-wider text-ink-faint mb-2">{en ? "Recommendation Model" : "ระบบจัดอันดับแนะนำ"}</p>
              <button
                type="button"
                onClick={() => setIsMlModelEnabled((prev) => !prev)}
                className={clsx(
                  "font-thai rounded-full px-4 py-2 text-sm transition-all duration-[var(--dur-fast)] min-h-[44px] flex items-center gap-1.5 border",
                  isMlModelEnabled
                    ? "bg-success/10 border-success/40 text-ink hover:bg-success/15"
                    : "border-hairline bg-surface text-ink hover:bg-surface-hover"
                )}
              >
                <span>{isMlModelEnabled ? "🧠" : "⚖️"}</span>
                <span>
                  {isMlModelEnabled
                    ? (en ? "ML Recommender" : "ML Recommender (หลัก)")
                    : (en ? "Weighted Scorer" : "Weighted Scorer (สำรอง)")}
                </span>
              </button>
            </div>
            
            {sharedLinkId && (
              <div className="w-full mt-4 border-t border-hairline pt-4">
                <BudgetTracker sharedLinkId={sharedLinkId} en={en} />
              </div>
            )}
          </div>

          <div className="mt-5">
            <CategoryFilter available={groupsHere} selected={catGroups} onChange={setCatGroups} />
          </div>
        </div>
      </section>



      {/* Today's prep + microclimate compare + live companion — all from real data */}
      {advisory && (
        <section className="arnfa-grid mt-1">
          <div className="col-content grid items-start gap-4 lg:grid-cols-2 max-w-4xl">
            <TodayAdvisory advisory={advisory} lat={center.lat} lng={center.lng} dayOffset={dayOffset} />
            <div className="grid gap-4">
              <BeachConditions lat={center.lat} lng={center.lng} />
              <SkyAround currentKey={districtKey} lat={center.lat} lng={center.lng} onPick={setDistrictKey} />
              <LiveCompanion pois={districtData?.pois ?? []} />
              <SatelliteHaze lat={center.lat} lng={center.lng} airLevel={air?.level} />
            </div>
          </div>
        </section>
      )}

      {/* ML Recommendations tailored to current weather & category preferences */}
      <MlRecommendations
        districtKey={districtKey}
        sky={nowSky}
        vibes={Array.from(catGroups)}
        en={en}
      />

      {/* TAT nearby attractions — real photos from การท่องเที่ยวแห่งประเทศไทย */}
      <TatNearbyStrip lat={center.lat} lng={center.lng} en={en} />

      {/* Figma-style Interactive Discover & Add Places Section */}
      <FigmaAddPlaces
        pois={districtData?.pois ?? []}
        boostedPoiIds={boostedPoiIds}
        onToggleBoost={handleToggleBoost}
        en={en}
        sky={nowSky}
        centerLat={center.lat}
        centerLng={center.lng}
      />

      {/* Results */}
      <section className="arnfa-grid section-minor">
        <div className="col-content">
          {error && (
            <div className="font-thai rounded-2xl border border-hairline bg-surface p-6 text-ink-muted">
              {en ? `Can't read the sky right now — ${error}. Try again (we never guess the weather).` : `ดูฟ้าตอนนี้ไม่ได้ — ${error}. ลองใหม่อีกครั้งนะ (เราไม่เดาฟ้าให้)`}
            </div>
          )}

          {(!activePlan || loading) && !error && (
            <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
              <div>
                <p className="font-thai text-sm text-ink-faint mb-4">{en ? `Reading the sky — ${districtEn}` : `กำลังอ่านฟ้า ${districtTh}`}</p>
                <PlanSkeleton />
              </div>
              <div className="hidden lg:block lg:h-[520px] rounded-3xl border border-hairline bg-surface/50 animate-pulse" />
            </div>
          )}

          {activePlan && !loading && (
            <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
              <div>
                {rainTargetSlot !== null && rainSlot === null && (
                  <button type="button" onClick={() => setRainSlot(rainTargetSlot)}
                    className="font-thai mb-5 w-full rounded-2xl border border-dashed border-rain/40 bg-rain/5 px-5 py-4 text-left text-sm text-ink-muted transition-colors hover:bg-rain/10 min-h-[44px]">
                    <span className="font-medium text-rain">{en ? "Try:" : "ลองดู:"}</span> {en ? "what if it rains this afternoon?" : "ถ้าฝนตกตอนบ่าย Arnfah จะทำยังไง?"} →
                  </button>
                )}

                {/* แผน B — the rain what-if is ACTIVE: tell the user they're looking at a
                    hypothetical sky, with an honest way back to the real forecast. */}
                {rainSlot !== null && (
                  <div className="mb-5 flex flex-wrap items-center gap-3 rounded-2xl border border-rain/30 bg-rain/5 px-4 py-3">
                    <span className="font-thai text-xs text-ink-muted">
                      <b className="font-medium text-rain">{en ? "Plan B" : "แผน B"}</b>
                      {" — "}{en ? "you're seeing what the plan does if it rains here (real plan above is unaffected)." : "คุณกำลังดูว่าแผนจะเปลี่ยนยังไงถ้าฝนตกที่นี่ (แผนจริงข้างบนไม่เปลี่ยน)"}
                    </span>
                    <button type="button" onClick={() => setRainSlot(null)}
                      className="font-thai ml-auto min-h-[44px] rounded-full border border-hairline px-3 py-1.5 text-xs text-ink-muted transition-colors hover:bg-surface hover:text-ink">
                      {en ? "back to plan A" : "กลับแผน A"}
                    </button>
                  </div>
                )}

                {swap && rainSlot !== null && (
                  <div className="mb-5">
                    <SwapCard active
                      from={{ name: swap.dropped.poi.name, skyState: "storm", arrivalLabel: swap.dropped.arrivalLabel, reason: lang === "zh" ? `${swap.dropped.arrivalLabel} 有雨` : en ? `rain by ${swap.dropped.arrivalLabel}` : `ฝนเข้า ${swap.dropped.arrivalLabel}` }}
                      to={{ name: swap.added.poi.name, skyState: swap.added.skyState, arrivalLabel: swap.added.arrivalLabel, walkMin: Math.max(1, Math.round(walkMinutes(swap.dropped.poi.lat, swap.dropped.poi.lng, swap.added.poi.lat, swap.added.poi.lng))), why: lang === "zh" ? "适合避雨的舒适室内" : en ? "a comfy indoor spot for the rain" : "ในร่มแบบดีตอนฝน หลบสบาย" }}
                      onAccept={() => {
                        // flywheel: user took the rain-swap suggestion → that POI fits rain
                        void castFeedback(swap.added.poi.id, "accept_swap", { inRain: true, context: { from: swap.dropped.poi.id, district: districtKey } });
                        setRainSlot(null);
                      }}
                      onDismiss={() => {
                        void castFeedback(swap.added.poi.id, "dismiss", { context: { from: swap.dropped.poi.id, district: districtKey } });
                        setRainSlot(null);
                      }} />
                  </div>
                )}

                <SkyTimeline forecast={forecast ?? []} stops={activePlan.stops} startHourIndex={startHourIndex} />

                <div className="relative">
                  <div className="absolute top-4 bottom-0 left-[3.35rem] w-px bg-hairline z-0" />
                  <ol className="space-y-3">
                    {activePlan.stops.map((stop, i) => {
                      const deal = deals.get(stop.poi.id);
                      const showDeal = !!deal && dealMatchesWeather(deal.weatherTrigger, stop.skyState);
                      const prev = i > 0 ? activePlan.stops[i - 1] : null;
                      return (
                      <Fragment key={stop.poi.id}>
                      {prev && (() => {
                        const meters = routedHops[i] ? routedHops[i].meters : (hopEstimate(prev.poi.lat, prev.poi.lng, stop.poi.lat, stop.poi.lng).km * 1000);
                        const rainProb = stop.rainProb;
                        const trafficRisk = stop.trafficAlert ? stop.trafficAlert.riskScore : 0;
                        const choice = selectTravelMode({
                          distanceMeters: meters,
                          rainProb,
                          trafficRiskScore: trafficRisk,
                          travelerProfile: "standard"
                        });

                        const mlMode = mlModes[i];
                        // The MNL model owns the very-short-distance sanity rule
                        // (selectTravelMode) — duplicating it here would override every
                        // profile it knows about, so we trust the model's verdict.
                        const recommendedMode = mlMode ?? choice.recommendedMode;

                        const modeEmoji = mlModesLoading ? "🔄" : recommendedMode === "walk" ? "🚶" : recommendedMode === "transit" ? "🚇" : recommendedMode === "bike" ? "🚲" : "🚖";
                        const modeLabel = mlModesLoading ? "..." : recommendedMode === "walk" ? (en ? "Walk" : "เดินเท้า") : recommendedMode === "transit" ? (en ? "Transit" : "รถไฟฟ้า/สาธารณะ") : recommendedMode === "bike" ? (en ? "Bike" : "จักรยาน") : (en ? "Taxi/Car" : "แท็กซี่/รถยนต์");

                        const lookupMode = recommendedMode === "drive" ? "taxi" : (recommendedMode === "bike" ? "walk" : recommendedMode);
                        const minutes = choice.estimatedMinutes[lookupMode as "walk" | "transit" | "taxi"] || choice.estimatedMinutes[choice.recommendedMode];

                        return (
                          <li className="-my-1 flex items-center relative z-10 font-thai text-xs text-ink-faint" aria-hidden>
                            <div className="w-[3.35rem] shrink-0" />
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1 pl-4">
                              <span>{routedHops[i] ? `🧭 ${routedHopLabel(routedHops[i].minutes, routedHops[i].meters, en)}` : hopLabel(hopEstimate(prev.poi.lat, prev.poi.lng, stop.poi.lat, stop.poi.lng), en)}</span>
                              <span className="inline-flex items-center gap-1 bg-surface px-2 py-0.5 rounded-full border border-hairline shadow-sm hover:scale-[1.02] transition-transform cursor-help"
                                title={en ? choice.reason.en : choice.reason.th}>
                                <span aria-hidden>{modeEmoji}</span>
                                <span className="font-semibold text-ink-muted text-[9px] uppercase tracking-wider">{en ? "ML Choice: " : "แนะนำ: "}{modeLabel} ({minutes} {en ? "min" : "นาที"})</span>
                              </span>
                            </div>
                          </li>
                        );
                      })()}
                      <li className="flex items-start relative z-10">
                        {/* Time Column */}
                        <div className="w-[3.35rem] pt-3 shrink-0 text-right pr-3">
                          <span className="font-display font-medium text-ink-muted text-sm tabular-nums tracking-tight">
                            {new Date(stop.arrivalHourISO).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        {/* Dot Column */}
                        <div className="flex flex-col items-center pt-[1.125rem] -ml-px shrink-0 w-1">
                          <div className="h-2 w-2 rounded-full border border-ink/40 bg-surface shadow-[0_0_0_4px_var(--arnfa-paper)] z-10" />
                        </div>
                        {/* Card Column */}
                        <div className="flex-1 ml-4 rounded-3xl border border-hairline bg-surface/90 p-4 shadow-sm transition-shadow hover:shadow-md af-lift"
                          style={{ borderTopColor: ({ clear: "var(--arnfa-accent-sun)", partly: "var(--arnfa-success)", cloudy: "var(--arnfa-hairline)", rain: "var(--arnfa-accent-rain)", storm: "var(--arnfa-accent-indoor-warm)", night: "#4A5878" } as Record<string, string>)[stop.skyState] ?? "var(--arnfa-hairline)", borderTopWidth: "3px" }}>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2">
                            <h3 className="font-thai font-medium text-ink truncate flex-1">{stop.poi.name}</h3>
                            <SkyChip state={stop.skyState} arrivalLabel={stop.arrivalLabel} tempC={stop.tempC} rainProb={stop.rainProb} size="sm" />
                          </div>
                          
                          <div className="flex items-start gap-3">
                            <PoiPhoto poi={stop.poi} skyState={stop.skyState} className="h-12 w-12 rounded-xl shrink-0 object-cover" />
                            <p className="font-thai text-sm text-ink-muted leading-snug">
                              {categoryLabel(stop.poi.category, en)} — {stop.reason}
                            </p>
                          </div>

                          {showDeal && deal && (
                            <a {...(deal.url ? { href: deal.url, target: "_blank", rel: "noopener noreferrer" } : {})}
                              className="font-thai mt-3 inline-flex items-center gap-1.5 rounded-full border border-sun/40 bg-sun/[0.08] px-2.5 py-1 text-xs text-ink">
                              <span aria-hidden>🏷️</span>
                              <span className="font-medium">{deal.title}</span>
                              <span className="text-ink-faint">{deal.merchantName}</span>
                            </a>
                          )}
                          
                          {stop.trafficAlert && stop.trafficAlert.riskScore > 35 && (
                            <div className="mt-3 rounded-2xl border border-indoor-warm/20 bg-indoor-warm/[0.03] p-3 text-xs flex flex-col gap-1.5">
                              <div className="flex items-center justify-between font-medium">
                                <span className="text-indoor-warm flex items-center gap-1">
                                  <span>⚠️</span>
                                  <span>{en ? "ML Traffic & Weather Hazard Alert" : "แจ้งเตือนความเสี่ยงจราจรและอากาศ (ML)"}</span>
                                </span>
                                <span className="font-display font-semibold text-indoor-warm bg-indoor-warm/10 px-1.5 py-0.5 rounded-md">
                                  {stop.trafficAlert.riskScore}/100
                                </span>
                              </div>
                              <p className="font-thai text-[0.7rem] text-ink-muted leading-relaxed">
                                {en ? stop.trafficAlert.recommendation.en : stop.trafficAlert.recommendation.th}
                              </p>
                              {stop.trafficAlert.diagnostics && (en ? stop.trafficAlert.diagnostics.en : stop.trafficAlert.diagnostics.th)?.length > 0 && (
                                <div className="flex flex-wrap gap-1 mt-0.5">
                                  {(en ? stop.trafficAlert.diagnostics.en : stop.trafficAlert.diagnostics.th)?.map((diag, index) => (
                                    <span key={index} className="text-[0.62rem] bg-paper/60 px-1.5 py-0.5 rounded-full border border-hairline text-ink-faint">
                                      {diag}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                          
                          {stop.recommendationDetails && (
                            <div className="mt-3 rounded-2xl border border-hairline bg-paper/40 p-3 text-xs flex flex-col gap-2">
                              <div className="flex items-center justify-between">
                                <span className="font-semibold text-ink-muted">
                                  {stop.recommendationDetails.usedMlModel
                                    ? (en ? "🧠 ML Recommendation" : "🧠 ระบบแนะนำด้วย ML")
                                    : (en ? "⚖️ Hybrid Recommendation" : "⚖️ ระบบแนะนำด้วย Hybrid Scorer")}
                                </span>
                                <span className="font-display font-semibold text-rain bg-rain/10 px-2 py-0.5 rounded-full text-[10px]">
                                  {en ? `Score: ${stop.recommendationDetails.totalScore}%` : `คะแนนแนะนำ: ${stop.recommendationDetails.totalScore}%`}
                                </span>
                              </div>

                              <div className="space-y-1 my-1">
                                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-hairline">
                                  <div className="bg-sun" style={{ width: `${stop.recommendationDetails.explanation.scorePercentInterest}%` }} title={`Interest: ${stop.recommendationDetails.explanation.scorePercentInterest}%`} />
                                  <div className="bg-success" style={{ width: `${stop.recommendationDetails.explanation.scorePercentConvenience}%` }} title={`Convenience: ${stop.recommendationDetails.explanation.scorePercentConvenience}%`} />
                                  <div className="bg-rain" style={{ width: `${stop.recommendationDetails.explanation.scorePercentWeather}%` }} title={`Weather: ${stop.recommendationDetails.explanation.scorePercentWeather}%`} />
                                </div>
                                <div className="flex justify-between text-[0.55rem] text-ink-faint">
                                  <span>🎯 {stop.recommendationDetails.explanation.scorePercentInterest}%</span>
                                  <span>🚗 {stop.recommendationDetails.explanation.scorePercentConvenience}%</span>
                                  <span>☀️ {stop.recommendationDetails.explanation.scorePercentWeather}%</span>
                                </div>
                              </div>

                              <div className="flex flex-wrap gap-1 mt-0.5">
                                {stop.recommendationDetails.explanation.matchesInterest && (
                                  <span className="text-[0.62rem] font-thai bg-sun/10 text-ink-muted border border-sun/20 px-2 py-0.5 rounded-full">
                                    🎯 {en ? "Matches Interest" : "แนะนำเพราะตรงกับความสนใจ"}
                                  </span>
                                )}
                                {stop.recommendationDetails.explanation.convenientTravel && (
                                  <span className="text-[0.62rem] font-thai bg-success/10 text-ink-muted border border-success/20 px-2 py-0.5 rounded-full">
                                    🚗 {en ? "Convenient Travel" : "เดินทางสะดวก"}
                                  </span>
                                )}
                                {stop.recommendationDetails.explanation.weatherSuitable && (
                                  <span className="text-[0.62rem] font-thai bg-rain/10 text-ink-muted border border-rain/20 px-2 py-0.5 rounded-full">
                                    ☀️ {en ? "Weather Suitable" : "เหมาะกับอากาศ"}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                          
                          <div className="mt-3 border-t border-hairline pt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                            {stop.openStatus === "open" && <span className="text-success">{en ? "open now" : "เปิดอยู่"}</span>}
                            {stop.openStatus === "closed" && <span className="text-indoor-warm">{en ? "closed now" : "ปิดตอนนี้"}</span>}
                            {stop.openStatus === "unknown" && <span className="text-ink-faint">{en ? "hours unclear" : "เวลาเปิดไม่แน่ชัด"}</span>}
                            {stop.poi.crowd && stop.poi.crowd.n >= 3 ? (
                              <span className="inline-flex items-center gap-1 text-success" title={en ? "refined by real visitors" : "ปรับจากฟีดแบ็กจริงของคนที่ไปมา"}>
                                <span aria-hidden>✦</span>{en ? `learned from ${stop.poi.crowd.n}` : `เรียนรู้จาก ${stop.poi.crowd.n} ครั้ง`}, {Math.round(stop.poi.crowd.okRate * 100)}% {en ? "ok" : "โอเค"}
                                {stop.poi.crowd.rainOkRate !== null && stop.poi.crowd.rainN >= 2 ? (
                                  <span className="text-rain">
                                     · {en ? `${stop.poi.crowd.rainN}× rain-checked` : `ยืนยันตอนฝนตก ${stop.poi.crowd.rainN} ครั้ง`}
                                  </span>
                                ) : null}
                              </span>
                            ) : stop.poi.profile.confidence < 0.5 ? (
                              <span className="text-ink-faint">{en ? "profile unsure" : "โปรไฟล์ยังไม่ชัด"}</span>
                            ) : null}
                            <div className="ml-auto flex items-center gap-3">
                              <a href={mapsPoiUrl(stop.poi.lat, stop.poi.lng, stop.poi.name)} target="_blank" rel="noopener noreferrer" className="text-rain font-medium hover:underline">{en ? "navigate ↗" : "นำทาง ↗"}</a>
                              {stop.poi.website && <a href={stop.poi.website} target="_blank" rel="noopener noreferrer" className="text-rain font-medium hover:underline">{en ? "website ↗" : "เว็บไซต์ ↗"}</a>}
                            </div>
                          </div>
                          
                          {CROWD_ENABLED && <div className="mt-3"><StopFeedback poiId={stop.poi.id} skyState={stop.skyState} rainProb={stop.rainProb} district={districtKey} en={en} /></div>}
                        </div>
                      </li>
                      </Fragment>
                    ); })}
                  </ol>
                </div>

                {activePlan.stops.length === 0 && (
                  <p className="font-thai text-ink-faint py-8 text-center">{en ? "Nothing fits right now — try more time, another area, or a different vibe." : "ไม่มีที่แนะนำในเวลานี้ — ลองเพิ่มเวลา เปลี่ยนย่าน หรือเปลี่ยนแนวดู"}</p>
                )}

                {activePlan.stops.length > 0 && (
                  <div className="mt-8 flex flex-col sm:flex-row items-stretch sm:items-center gap-3 bg-surface p-4 rounded-3xl shadow-sm border border-hairline relative z-10 af-lift">
                    <div className="flex-1">
                      {user ? (
                        <button type="button" onClick={doSave} disabled={saveState !== "idle"}
                          className="font-thai flex w-full h-12 items-center justify-center gap-2 rounded-full bg-ink px-6 text-[0.95rem] font-medium text-paper transition-all hover:bg-ink-muted hover:shadow-md hover:-translate-y-0.5 disabled:opacity-60 disabled:hover:translate-y-0 disabled:hover:shadow-none">
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
                            <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                            <polyline points="17 21 17 13 7 13 7 21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                            <polyline points="7 3 7 8 15 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                          {saveState === "saved" ? (en ? "Saved ✓" : "บันทึกแล้ว ✓") : saveState === "saving" ? (en ? "Saving…" : "กำลังเซฟ…") : (en ? "Save this trip" : "บันทึกทริปนี้")}
                        </button>
                      ) : (
                        <Link href="/trips" className="font-thai flex w-full h-12 items-center justify-center gap-2 rounded-full bg-ink px-6 text-[0.95rem] font-medium text-paper transition-all hover:bg-ink-muted hover:shadow-md hover:-translate-y-0.5">
                          {en ? "Sign in to save" : "เข้าสู่ระบบเพื่อเซฟ"}
                        </Link>
                      )}
                    </div>
                    <div className="flex gap-3">
                      <div className="flex-1 sm:flex-none">
                        <ShareButton url={shareUrl} />
                      </div>
                      <a href={mapsTripUrl(activePlan.stops.map((s) => ({ lat: s.poi.lat, lng: s.poi.lng })))} target="_blank" rel="noopener noreferrer"
                        className="font-thai flex h-12 flex-1 sm:flex-none items-center justify-center gap-2 rounded-full border border-hairline bg-paper px-5 text-sm font-medium text-ink transition-all hover:bg-surface hover:shadow-sm"
                        title={en ? "Open in Google Maps" : "เปิดใน Google Maps"}>
                        <span className="hidden sm:inline">{en ? "Map" : "แผนที่"}</span>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
                          <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                          <circle cx="12" cy="10" r="3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </a>
                    </div>
                  </div>
                )}
                
                <div className="mt-8 space-y-4">
                  <TransitNearby lat={center.lat} lng={center.lng} />
                  <GoThere districtKey={districtKey} areaTh={districtTh} areaEn={districtEn} stayIn={outdoorPenalty > 0.25} />
                  {/* Rest stops are a road-trip thing → only for drive-to destinations, not walkable city areas */}
                  {(meta?.tier === "province" || meta?.tier === "spot") && <RestAreasNearby lat={center.lat} lng={center.lng} />}
                  <CoolingNearby lat={center.lat} lng={center.lng} active={outdoorPenalty > 0.15 || (!!air && (air.pm25 ?? 0) > 37.5)} />
                  <BmaGreenSpaces lat={center.lat} lng={center.lng} />
                  <CityReports lat={center.lat} lng={center.lng} />
                </div>
                <div className="mt-6 border-t border-hairline pt-5">
                  <MerchantCTA />
                </div>
              </div>

              <div className="h-[500px] sm:h-[600px] lg:h-auto lg:min-h-[700px] lg:sticky lg:top-6 lg:-mt-4">
                <PlanMap stops={activePlan.stops} center={center} mlModes={mlModes} />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Real photos of notable, photo-linked places in this area (Wikimedia Commons) */}
      {districtData && <AreaHighlights pois={districtData.pois} />}

      {/* Real-time Geo-fence mapped to the active trip plan */}
      <WeatherGeoFence targetPois={activePlan ? activePlan.stops.map((s) => s.poi) : []} triggerRadiusInMeters={500} />

      <SiteFooter />
    </main>
  );
}

export function PlanClient() {
  return (
    <Suspense fallback={<div className="min-h-screen" />}>
      <PlanInner />
    </Suspense>
  );
}

// ── TAT Nearby Attractions Strip ────────────────────────────────────────────
type TatPlaceBrief = { placeId: string; name: string; thumbnailUrl: string[]; location: { province: { name: string }; district: { name: string } }; distance?: number };

function TatNearbyStrip({ lat, lng, en }: { lat: number; lng: number; en: boolean }) {
  const [places, setPlaces] = useState<TatPlaceBrief[]>([]);
  const [down, setDown] = useState(false); // upstream unavailable ≠ "nothing nearby"
  useEffect(() => {
    if (!lat || !lng) return;
    let cancelled = false;
    setDown(false);
    fetch(`/api/tat?lat=${lat}&lng=${lng}&limit=8`)
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { places?: TatPlaceBrief[]; unavailable?: boolean }) => {
        if (cancelled) return;
        if (d.unavailable) { setDown(true); setPlaces([]); return; }
        setPlaces((d.places ?? []).filter(p => p.thumbnailUrl?.length > 0));
      })
      .catch(() => { if (!cancelled) setDown(true); });
    return () => { cancelled = true; };
  }, [lat, lng]);

  // Honest: name the unreachable source instead of silently showing nothing.
  if (down) {
    return (
      <section className="arnfa-grid mt-3 mb-1">
        <div className="col-content">
          <p className="font-thai text-[0.7rem] text-ink-faint">
            {en ? "TAT attractions are unavailable right now" : "ดึงสถานที่จาก ททท. ไม่ได้ตอนนี้"}
          </p>
        </div>
      </section>
    );
  }
  if (places.length === 0) return null;

  return (
    <section className="arnfa-grid mt-3 mb-1">
      <div className="col-content">
        <h3 className="flex items-center gap-2 mb-3 font-display text-[0.7rem] uppercase tracking-[0.2em] text-ink-faint">
          <span className="text-base">📍</span>
          {en ? "Nearby attractions (TAT)" : "สถานที่ใกล้เคียงจาก ททท."}
        </h3>
        <div className="flex gap-3 overflow-x-auto pb-2 -mx-1 px-1 snap-x snap-mandatory scrollbar-hide" style={{ scrollbarWidth: "none" }}>
          {places.map(p => (
            <div key={p.placeId} className="snap-start shrink-0 w-[200px] group">
              <div className="relative aspect-[4/3] overflow-hidden rounded-xl border border-hairline shadow-sm">
                <img src={p.thumbnailUrl[0]} alt={p.name} className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105" loading="lazy" />
                <div className="absolute inset-0 bg-gradient-to-t from-black/50 to-transparent" />
                {p.distance != null && (
                  <span className="absolute top-2 right-2 rounded-full bg-white/90 px-2 py-0.5 font-thai text-[0.55rem] font-medium text-ink">
                    {p.distance < 1000 ? `${p.distance}m` : `${(p.distance / 1000).toFixed(1)}km`}
                  </span>
                )}
                <div className="absolute inset-x-2 bottom-2">
                  <p className="font-thai text-xs font-medium text-white leading-tight line-clamp-2 drop-shadow">{p.name}</p>
                  <p className="font-thai text-[0.55rem] text-white/80 mt-0.5">{p.location?.district?.name}</p>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
