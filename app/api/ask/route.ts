import { NextRequest, NextResponse } from "next/server";
import { nimChat, nimConfigured, extractJson } from "@/lib/ai/nim";
import { sovereignConfigured, sovereignChat, isMostlyThai } from "@/lib/ai/sovereign";
import { DISTRICTS } from "@/lib/poi/registry.generated";
import { districtMeta, loadDistrict } from "@/lib/poi/districts";
import { getForecast } from "@/lib/weather/chain";
import { buildPlan } from "@/lib/plan/buildPlan";
import { overlayCrowd } from "@/lib/poi/crowd";
import { startIndexForDay, TH_DOW } from "@/lib/plan/days";
import { filterByGroups, VIBES } from "@/lib/plan/categories";
import { bkkNow } from "@/lib/bkkNow";
import { nearbyIncidents } from "@/lib/transport/incidents";
import { dayAdvisory } from "@/lib/core/advisory";
import { hopEstimateForWeather } from "@/lib/plan/transit";
import {
  rateLimit,
  clientIp,
  tooMany,
  getSupabaseUser,
  checkGlobalAiBudget,
  incrementGlobalAiBudget,
  checkDailyLimit,
} from "@/lib/ratelimit";
import { fetchAirForecast, dayPeak, airPeakIsBad } from "@/lib/air/forecast";
import { fetchFloodTrend } from "@/lib/flood/flood";
import { TfIdfRecommender } from "@/lib/ai/recommender";
import type { TransitRoute } from "@/components/RouteTimeline";

/**
 * POST /api/ask — "Arnfa AI": turns a free-text Thai/English request into a
 * REAL weather-fit plan. (1) LLM extracts intent → (2) the SAME pure engine the UI
 * uses builds the plan from real forecast + POIs + air + crowd → (3) LLM narrates
 * that real plan. Iron Rule 0: zero fabricated places, weather, or routes.
 */
export const runtime = "nodejs";
export const maxDuration = 45;

/** The multi-turn intent a client may echo back — whitelisted to the real engine's
 *  vocabulary, then re-validated below. An LLM-invented field can never widen it. */
type Intent = {
  area?: string;
  day?: number;
  budget?: number;
  vibes?: string[];
  avoidRain?: boolean;
};

// Recursive check for disallowed system/tool roles smuggled in client JSON
function hasDisallowedRole(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  if (Array.isArray(obj)) {
    return obj.some(hasDisallowedRole);
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec.role === "string") {
    const r = rec.role.toLowerCase().trim();
    if (r !== "user" && r !== "assistant") return true;
  }
  for (const k of Object.keys(rec)) {
    if (hasDisallowedRole(rec[k])) return true;
  }
  return false;
}

function airLevelFromPeak(peak: { pm25: number; usAqi: number } | null): string {
  if (!peak) return "unknown";
  if (peak.pm25 >= 55.5 || peak.usAqi >= 151) return "very-unhealthy";
  if (peak.pm25 > 37.5 || peak.usAqi > 100) return "unhealthy";
  if (peak.pm25 >= 25 || peak.usAqi >= 75) return "warn";
  return "good";
}

export async function POST(req: NextRequest) {
  // 1) Kill switch
  if (process.env.AI_KILL_SWITCH === "true" || process.env.NEXT_PUBLIC_AI_KILL_SWITCH === "true") {
    return NextResponse.json(
      { error: "AI service temporarily disabled due to budget limits" },
      { status: 503 },
    );
  }

  // 2) Global daily budget cap
  if (!checkGlobalAiBudget(500)) {
    return NextResponse.json({ error: "Global daily AI budget exceeded" }, { status: 503 });
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_json" }, { status: 400 });
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json({ error: "bad_json" }, { status: 400 });
  }

  // 3) Reject if body contains injected LLM roles
  if (hasDisallowedRole(rawBody)) {
    return NextResponse.json({ error: "unauthorized_role_detected" }, { status: 400 });
  }

  const body = rawBody as Record<string, unknown>;
  const message = String(body.message ?? "");

  // 4) Limit payload: message length
  if (message.length > 500) {
    return NextResponse.json({ error: "payload_too_large" }, { status: 400 });
  }

  let prior: Intent | null = null;
  if (body.prior && typeof body.prior === "object" && !Array.isArray(body.prior)) {
    const p = body.prior as Record<string, unknown>;
    if (Object.keys(p).length > 10) {
      return NextResponse.json({ error: "payload_too_large" }, { status: 400 });
    }
    // Whitelist echoed-back fields so clients cannot smuggle extra prompt fields.
    prior = {
      ...(typeof p.area === "string" ? { area: p.area.slice(0, 60) } : {}),
      ...(typeof p.day === "number" ? { day: p.day } : {}),
      ...(typeof p.budget === "number" ? { budget: p.budget } : {}),
      ...(Array.isArray(p.vibes) ? { vibes: p.vibes.filter((v): v is string => typeof v === "string").slice(0, 10) } : {}),
      ...(typeof p.avoidRain === "boolean" ? { avoidRain: p.avoidRain } : {}),
    };
  }

  if (!message.trim()) {
    return NextResponse.json({ error: "empty" }, { status: 400 });
  }

  // 5) Rate limit per user or IP (free-forever anonymous tier supported cleanly without 401 trap)
  const user = await getSupabaseUser(req);
  const ip = clientIp(req);

  if (user) {
    const rl = rateLimit(`ask:user:${user.id}`, 20, 600_000);
    if (!rl.ok) return tooMany(rl.retryAfter);
    if (!checkDailyLimit(`ask:daily:user:${user.id}`, 60)) {
      return NextResponse.json({ error: "daily_limit_exceeded", message: "Daily AI limit reached." }, { status: 429 });
    }
  } else {
    const rl = rateLimit(`ask:anon:${ip}`, 10, 600_000);
    if (!rl.ok) return tooMany(rl.retryAfter);
    if (!checkDailyLimit(`ask:daily:anon:${ip}`, 30)) {
      return NextResponse.json(
        { error: "daily_limit_exceeded", message: "Free daily AI limit reached. Please sign in or try again tomorrow." },
        { status: 429 },
      );
    }
  }

  incrementGlobalAiBudget();

  const isSovereignActive = sovereignConfigured();
  const hasLlmAccess = nimConfigured() || isSovereignActive;
  if (!hasLlmAccess) return NextResponse.json({ available: false, reason: "no_key" });

  // Ground the day words to offsets (Bangkok local).
  const bkk = bkkNow();
  const dow = bkk.getDay();
  const dayLines = Array.from({ length: 7 }, (_, o) => `${o}=${o === 0 ? "วันนี้" : o === 1 ? "พรุ่งนี้" : TH_DOW[(dow + o) % 7]}`).join(", ");
  const areaList = DISTRICTS.map((d) => `${d.key}:${d.th}`).join("\n");

  // 1) Extract intent (JSON) — grounded to real area keys + day offsets.
  const extractSys =
    `คุณคือตัวแยกความต้องการของแอป "อ่านฟ้า" (วางแผนเที่ยวตามสภาพอากาศในไทย) จากข้อความผู้ใช้ ตอบเป็น JSON เท่านั้น:\n` +
    `{"area":"<areaKey ที่ตรงกับย่าน/สถานที่ที่พูดถึงมากสุด ถ้าไม่ระบุให้เลือกที่เหมาะกับแนวที่อยากได้>","day":<0-6>,"budget":<150|240|420>,"vibes":<ส่วนย่อยของ ${JSON.stringify(VIBES)}>,"avoidRain":<true|false>}\n` +
    `วัน: ${dayLines} (default 0) · budget: 150=แวบเดียว 240=ครึ่งวัน 420=ทั้งวัน (default 240)\n` +
    `พื้นที่ทั้งหมด (areaKey:ชื่อไทย):\n${areaList}\nตอบเป็น JSON อย่างเดียว ห้ามมีข้อความอื่น`;
  const priorCtx = prior
    ? `[intent เดิมของผู้ใช้: ${JSON.stringify(prior)} — ข้อความนี้คือการแก้ไข/ต่อยอดจากอันนี้ คงค่าที่ผู้ใช้ไม่ได้เปลี่ยนไว้]\n`
    : "";

  let extractRaw: string | null = null;
  if (nimConfigured()) {
    extractRaw = await nimChat(
      [{ role: "system", content: extractSys }, { role: "user", content: priorCtx + message }],
      { maxTokens: 220, temperature: 0.15, deadlineMs: Date.now() + 9000 },
    );
  } else if (isSovereignActive) {
    extractRaw = await sovereignChat(
      [{ role: "system", content: extractSys }, { role: "user", content: priorCtx + message }],
      { maxTokens: 220, temperature: 0.15, deadlineMs: Date.now() + 9000 },
    );
  }
  const intent = extractRaw ? extractJson<Intent>(extractRaw) : null;

  // Resolve to a real area key (LLM key → fuzzy name-in-message → default).
  let meta = intent?.area ? districtMeta(intent.area) : undefined;
  if (!meta) {
    const hit = DISTRICTS.find((d) => message.includes(d.th) || (d.en && message.toLowerCase().includes(d.en.toLowerCase())));
    meta = hit ? districtMeta(hit.key) : districtMeta("thonglor");
  }
  if (!meta) return NextResponse.json({ error: "no_area" }, { status: 500 });

  const day = Math.min(6, Math.max(0, Number(intent?.day) || 0));
  const budget = [150, 240, 420].includes(Number(intent?.budget)) ? Number(intent!.budget) : 240;
  const vibes = Array.isArray(intent?.vibes) ? intent!.vibes!.filter((v) => VIBES.includes(v)) : [];
  const avoidRain = !!intent?.avoidRain;

  // 2) Fetch real district + forecast + hazard/air signals BEFORE running buildPlan()
  let stops: {
    id: string;
    name: string;
    category: string;
    sky: string;
    arrival: string;
    tempC: number;
    rainProb: number;
    reason: string;
    crowd: { n: number; okRate: number } | null;
    routeFromPrev?: TransitRoute;
  }[] = [];
  let provider = "";
  let incidents: { title: string; titleEn: string }[] = [];
  let airPeak: { iso: string; pm25: number; usAqi: number } | null = null;
  let flood: { trend: string; todayDischarge: number } | null = null;

  try {
    const [districtRaw, forecast, incRes, airRes, floodRes] = await Promise.all([
      loadDistrict(meta.key),
      getForecast(meta.lat, meta.lng, 168),
      day === 0 ? nearbyIncidents(meta.lat, meta.lng) : Promise.resolve([]),
      fetchAirForecast(meta.lat, meta.lng, Math.min(day + 1, 7), AbortSignal.timeout(4000))
        .then((h) => dayPeak(h, day))
        .catch(() => null),
      fetchFloodTrend(meta.lat, meta.lng, AbortSignal.timeout(4000)).catch(() => null),
    ]);

    incidents = incRes;
    airPeak = airRes;
    flood = floodRes;

    const district = await overlayCrowd(districtRaw);
    const filteredPois = vibes.length ? filterByGroups(district.pois, new Set(vibes)) : district.pois;
    const activePois = filteredPois.length > 0 ? filteredPois : district.pois;

    // Lightweight TF-IDF boost for explicit names/keywords in the user's message without
    // truncating sheltered fallback POIs out of the district pool.
    let boostedPoiIds: string[] = [];
    if (message.trim().length > 0) {
      const recommender = new TfIdfRecommender();
      for (const p of activePois) {
        recommender.addDocument(p.id, `${p.name} ${p.category} ${p.nameTh || ""}`);
      }
      recommender.build();
      boostedPoiIds = recommender
        .recommend(`${message} ${vibes.join(" ")}`, 5)
        .filter((s) => s.score > 0.25)
        .map((s) => s.id);
    }

    const startHourIndex = startIndexForDay(forecast.hours, day, bkk);
    const window = forecast.hours.slice(startHourIndex, startHourIndex + Math.ceil(budget / 60) + 1);
    const adv = dayAdvisory(
      window.length ? window : forecast.hours,
      airPeak ? { pm25: airPeak.pm25, level: airLevelFromPeak(airPeak) } : null,
    );
    const outdoorPenalty = Math.min(1, Math.max(adv?.outdoorPenalty ?? 0, avoidRain ? 0.6 : 0));

    const plan = buildPlan(
      { ...district, pois: activePois },
      forecast.hours,
      {
        startHourIndex,
        budgetMin: budget,
        start: { lat: meta.lat, lng: meta.lng },
        outdoorPenalty,
        boostedPoiIds,
      },
    );

    provider = forecast.providerUsed ?? "";
    stops = plan.stops.map((s, i) => {
      let routeFromPrev: TransitRoute | undefined = undefined;
      if (i > 0) {
        const prev = plan.stops[i - 1].poi;
        const hop = hopEstimateForWeather(prev.lat, prev.lng, s.poi.lat, s.poi.lng, {
          rainProb: s.rainProb,
          rainIntensity: s.skyState === "storm" ? 0.9 : s.skyState === "rain" ? 0.5 : 0.1,
          heatIndex: s.tempC >= 38 ? 0.85 : s.tempC >= 34 ? 0.6 : 0.3,
          outdoorPenalty,
        });
        const distTh = hop.km < 1 ? `${Math.round(hop.km * 1000)} ม.` : `${hop.km.toFixed(1)} กม.`;
        const distEn = hop.km < 1 ? `${Math.round(hop.km * 1000)} m` : `${hop.km.toFixed(1)} km`;

        if (hop.mode === "walk") {
          routeFromPrev = {
            summary: `เดิน (~${distTh})`,
            summaryEn: `Walk (~${distEn})`,
            mode: "walk",
            durationMin: hop.min,
            steps: [
              {
                mode: "walk",
                instruction: `เดินไปยัง ${s.poi.name} (ระยะประมาณ ${distTh})`,
                instructionEn: `Walk to ${s.poi.name} (~${distEn})`,
                timeMin: hop.min,
              },
            ],
          };
        } else {
          const isWeatherRide = hop.weatherReason === "rain" || hop.weatherReason === "heat";
          routeFromPrev = {
            summary: isWeatherRide ? `รถโดยสาร / แท็กซี่ (~${distTh})` : `รถโดยสาร / ต่อรถ (~${distTh})`,
            summaryEn: isWeatherRide ? `Ride / Taxi (~${distEn})` : `Transit / Ride (~${distEn})`,
            mode: hop.weatherReason === "rain" ? "taxi" : "transit",
            durationMin: hop.min,
            ...(hop.weatherReason === "rain"
              ? {
                  weatherWarning: "มีโอกาสฝนตก แนะนำเดินทางแบบมีหลังคาแทนการเดิน",
                  weatherWarningEn: "Rain risk at arrival — covered ride recommended over walking.",
                }
              : hop.weatherReason === "heat"
                ? {
                    weatherWarning: "อากาศร้อน/ฝุ่นสูง แนะนำเลี่ยงการเดินกลางแจ้งระยะไกล",
                    weatherWarningEn: "High heat or dust — avoid long outdoor walks.",
                  }
                : {}),
            steps: [
              {
                mode: hop.weatherReason === "rain" ? "taxi" : "bus",
                instruction: `เดินทางต่อไปยัง ${s.poi.name} (~${distTh})`,
                instructionEn: `Travel to ${s.poi.name} (~${distEn})`,
                timeMin: hop.min,
              },
            ],
          };
        }
      }

      return {
        id: s.poi.id,
        name: s.poi.name,
        category: s.poi.category,
        sky: s.skyState,
        arrival: s.arrivalLabel,
        tempC: Math.round(s.tempC),
        rainProb: Math.round(s.rainProb * 100),
        reason: s.reason,
        crowd: s.poi.crowd ? { n: s.poi.crowd.n, okRate: s.poi.crowd.okRate } : null,
        routeFromPrev,
      };
    });
  } catch (e) {
    console.error("Engine failed:", e);
    return NextResponse.json({ error: "engine_unavailable" }, { status: 503 });
  }

  const dayLabel = day === 0 ? "วันนี้" : day === 1 ? "พรุ่งนี้" : TH_DOW[(dow + day) % 7];

  // 3) Narrate the REAL plan (the model only summarises what the engine produced).
  const planText = stops.length
    ? stops.map((s, i) => `${i + 1}. ${s.name} (${s.category}) ฟ้า:${s.sky} ${s.tempC}° ฝน${s.rainProb}% ~${s.arrival} — ${s.reason}`).join("\n")
    : "ไม่มีสถานที่ที่เข้ากับเงื่อนไขในช่วงเวลานี้";
  const hazardLine = incidents.length
    ? `\nเหตุจราจรจริงใกล้พื้นที่ตอนนี้ (ข้อมูล Longdo จริง ห้ามแต่งเพิ่ม): ${incidents.map((i) => i.title).join(" / ")}`
    : "";
  const airLine = airPeak && airPeakIsBad(airPeak)
    ? `\nพยากรณ์ฝุ่นล่วงหน้า (Open-Meteo CAMS จริง — เป็น "พยากรณ์" ไม่ใช่ค่าวัดสด): วันนั้นฝุ่นจะขึ้นไปแตะ PM2.5 ~${airPeak.pm25} (US-AQI ${airPeak.usAqi}) ราว ${airPeak.iso.slice(11, 16)} น. — เตือนให้เลี่ยงกิจกรรมกลางแจ้งช่วงนั้นได้`
    : "";
  const floodLine = flood && flood.trend === "rising"
    ? `\nระดับน้ำในแม่น้ำสายหลัก (ลุ่มเจ้าพระยา, GloFAS จริง) มีแนวโน้มสูงขึ้นช่วงสัปดาห์นี้ — พูดได้แค่เป็น "บริบทลุ่มน้ำ" ⛔ ห้ามบอกว่าถนน/ย่านจะน้ำท่วม (ข้อมูลนี้ไม่ได้บอกน้ำท่วมถนน)`
    : "";

  const narrateSys =
    `คุณคือ "อ่านฟ้า" ผู้ช่วยวางแผนเที่ยวส่วนตัวตามสภาพอากาศจริง ตอบเป็นภาษาไทยที่สุภาพ อบอุ่น เป็นกันเอง และเข้าใจง่ายสำหรับคนทั่วไป ` +
    `ตอบสรุปกระชับความยาว 2-4 ประโยคเป็น "ย่อหน้าเดียว" เท่านั้น เพื่อแนะนำทริปแบบเพื่อนสนิทชวนเที่ยว ` +
    `⛔ ห้ามตอบด้วยภาษาอื่นที่ไม่ใช่ภาษาไทยเด็ดขาด ` +
    `⛔ ห้ามใส่สัญลักษณ์ลิสต์ บูลเล็ต หัวข้อ ย่อย หรือตัวเลขข้อเด็ดขาด (เพราะ UI จะวาดการ์ดแสดงรายการให้อยู่แล้ว) ` +
    `⛔ ห้ามใช้ตัวหนา (**) หรือสัญลักษณ์พิเศษในการตกแต่งข้อความ ` +
    `⛔ ห้ามแต่งชื่อสถานที่ พยากรณ์อากาศ หรือตัวเลขเพิ่มเติมเองเด็ดขาด ให้ใช้เฉพาะข้อมูลตามที่ระบุไว้เท่านั้น ` +
    `ถ้าในทริปมีการหลบฝนหรือหลบฝุ่นให้บอกเหตุผลสั้นๆ ถ้ามีเหตุจราจรติดขัดหรืออุบัติเหตุให้เตือนเบาๆ 1 ประโยค และหากมีระดับน้ำแม่น้ำสูงให้พูดถึงในฐานะ "ข้อมูลลุ่มน้ำทั่วไป" โดยห้ามบอกว่าถนนจะน้ำท่วม`;

  const narrateUser = `คำขอผู้ใช้: "${message}"\nพื้นที่: ${meta.th} ${dayLabel}\nแผนจริงจาก engine:\n${planText}${hazardLine}${airLine}${floodLine}`;
  const narrateMsgs = [{ role: "system" as const, content: narrateSys }, { role: "user" as const, content: narrateUser }];
  let llm = "nim";
  let answer: string | null = null;

  if (isSovereignActive) {
    const s = await sovereignChat(narrateMsgs, {
      maxTokens: 220,
      temperature: 0.5,
      deadlineMs: Date.now() + 7000,
    });
    if (s && isMostlyThai(s)) { answer = s; llm = "thai-sovereign"; }
  }

  if (!answer && nimConfigured()) {
    answer = await nimChat(narrateMsgs, { maxTokens: 220, temperature: 0.55, deadlineMs: Date.now() + 11000 });
  }

  if (answer) answer = answer.replace(/\n\s*(?:\*\*|[-•*]|\d+[.)])[\s\S]*$/, "").replace(/\*\*/g, "").trim();
  if (!answer) {
    answer = stops.length
      ? `จัดให้แล้วสำหรับ${meta.th} (${dayLabel}) — เริ่มที่ ${stops[0].name} แล้วไล่ตามฟ้าทั้งวัน`
      : `ตอนนี้ยังไม่มีที่แนะนำใน${meta.th} ลองเปลี่ยนวันหรือแนวดูนะ`;
  }

  return NextResponse.json({
    available: true,
    answer,
    plan: { areaKey: meta.key, areaTh: meta.th, areaEn: meta.en, day, dayLabel, budget, stops },
    intent: { area: meta.key, day, budget, vibes, avoidRain },
    incidents,
    airForecast: airPeak && airPeakIsBad(airPeak) ? airPeak : null,
    flood: flood ? { trend: flood.trend, todayDischarge: flood.todayDischarge } : null,
    provider,
    llm,
    planUrl: `/plan?y=${meta.key}&d=${day}&t=${budget}`,
  });
}
