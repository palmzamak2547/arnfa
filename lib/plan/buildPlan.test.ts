import { describe, it, expect } from "vitest";
import { buildPlan, type SeedDistrict, type SeedPoi } from "./buildPlan";
import type { HourlyForecast } from "@/lib/weather/types";

// Two venues a stone's throw apart: one fully OUTDOOR (park), one INDOOR (gallery),
// with a calm clear forecast and a budget that fits exactly one stop. With no
// safety penalty the park (higher neutral interest) is chosen; raise the outdoor
// penalty (dangerous PM2.5 / heat) and the engine must switch to the indoor gallery.
function poi(id: string, category: string, p: Partial<SeedPoi["profile"]>, lat = 13.74, lng = 100.57): SeedPoi {
  return {
    id, osmId: 1, name: id, nameTh: null, lat, lng, category,
    profile: { outdoorness: 0.5, indoorness: 0.5, shade: 0.3, covered: 0.5, rainEnjoyment: 0.4, heatTolerance: 0.5, confidence: 0.7, ...p },
    openingHoursRaw: null, tags: {},
  };
}

const district: SeedDistrict = {
  district: "t", districtTh: "ทดสอบ", bbox: [13.73, 100.56, 13.75, 100.58], fetchedAt: "", count: 2,
  pois: [
    poi("park", "park", { outdoorness: 0.95, indoorness: 0.05, rainEnjoyment: 0.05, covered: 0.05 }, 13.7402, 100.5700),
    poi("gallery", "gallery", { outdoorness: 0.1, indoorness: 0.9, rainEnjoyment: 0.65, covered: 0.95 }, 13.7405, 100.5702),
  ],
};

const forecast: HourlyForecast[] = Array.from({ length: 12 }, (_, i) => ({
  hourISO: `2026-06-01T${String(9 + i).padStart(2, "0")}:00`,
  tempC: 31, apparentTempC: 33, rainProb: 0.05, rainIntensity: 0, heatIndex: 0.3,
  cloudCover: 0.2, uvIndex: 6, windSpeedKmh: 8, windDirectionDeg: 180, humidity: 0.6,
  weatherCode: 1, provider: "open-meteo", fetchedAt: "",
}));

const opts = { startHourIndex: 0, budgetMin: 80, start: { lat: 13.7402, lng: 100.5700 } };

describe("buildPlan outdoorPenalty (safety lever)", () => {
  it("no penalty → the outdoor park is the pick", () => {
    const plan = buildPlan(district, forecast, { ...opts, outdoorPenalty: 0 });
    expect(plan.stops.length).toBeGreaterThan(0);
    expect(plan.stops[0].poi.category).toBe("park");
  });

  it("high penalty → switches to the indoor gallery", () => {
    const plan = buildPlan(district, forecast, { ...opts, outdoorPenalty: 0.85 });
    expect(plan.stops.length).toBeGreaterThan(0);
    expect(plan.stops[0].poi.category).toBe("gallery");
  });

  it("indoor venue scores are unaffected by the penalty (only outdoorness scales)", () => {
    const a = buildPlan(district, forecast, { ...opts, budgetMin: 200, outdoorPenalty: 0 });
    const b = buildPlan(district, forecast, { ...opts, budgetMin: 200, outdoorPenalty: 0.85 });
    const galleryA = a.stops.find((s) => s.poi.id === "gallery");
    const galleryB = b.stops.find((s) => s.poi.id === "gallery");
    // gallery present in both; penalty must not erase indoor options
    expect(galleryA && galleryB).toBeTruthy();
  });
});

describe("buildPlan traffic incidents (hazard penalty)", () => {
  it("traffic incident near park -> switches to gallery", () => {
    const testDistrict: SeedDistrict = {
      ...district,
      pois: [
        poi("park", "park", { outdoorness: 0.95, indoorness: 0.05, rainEnjoyment: 0.05, covered: 0.05 }, 13.7402, 100.5700),
        poi("gallery", "gallery", { outdoorness: 0.1, indoorness: 0.9, rainEnjoyment: 0.65, covered: 0.95 }, 13.7550, 100.5850),
      ],
    };
    const plan = buildPlan(testDistrict, forecast, {
      ...opts,
      budgetMin: 120,
      trafficIncidents: [
        {
          lat: 13.7402,
          lng: 100.5701, // extremely close to the park
          title: "Accident",
          desc: "Severe car crash",
          titleEn: "Accident",
          descEn: "Severe car crash",
          ml: {
            riskScore: 90,
            recommendation: { th: "เลี่ยงเส้นทาง", en: "Avoid this route" },
            diagnostics: { th: ["อุบัติเหตุรุนแรง"], en: ["Severe accident"] },
          },
        },
      ],
    });
    expect(plan.stops.length).toBeGreaterThan(0);
    // Park should be penalized and gallery should be selected instead
    expect(plan.stops[0].poi.category).toBe("gallery");
  });

  it("populates trafficAlert in the stop object", () => {
    const plan = buildPlan(district, forecast, {
      ...opts,
      budgetMin: 200, // budget for both stops
      trafficIncidents: [
        {
          lat: 13.7402,
          lng: 100.5701, // extremely close to the park
          title: "Accident",
          desc: "Severe car crash",
          titleEn: "Accident",
          descEn: "Severe car crash",
          ml: {
            riskScore: 90,
            recommendation: { th: "เลี่ยงเส้นทาง", en: "Avoid this route" },
            diagnostics: { th: ["อุบัติเหตุรุนแรง"], en: ["Severe accident"] },
          },
        },
      ],
    });
    const parkStop = plan.stops.find((s) => s.poi.id === "park");
    expect(parkStop).toBeTruthy();
    expect(parkStop!.trafficAlert).toBeDefined();
    expect(parkStop!.trafficAlert!.riskScore).toBe(90);
    expect(parkStop!.trafficAlert!.recommendation.en).toBe("Avoid this route");
  });
});

describe("buildPlan ML mode, multi-modal hops, open tiebreaker, and ISO hour parsing", () => {
  it("routes ML mode scoring directly into stop selection before trip planning", () => {
    const mlDistrict: SeedDistrict = {
      ...district,
      pois: [
        poi("close-cafe", "cafe", { outdoorness: 0.1, indoorness: 0.9, covered: 0.9, confidence: 0.8 }, 13.7405, 100.5700),
        poi("far-museum", "museum", { outdoorness: 0.1, indoorness: 0.9, covered: 0.9, confidence: 0.8 }, 13.7760, 100.5700),
      ],
    };
    const taste = { cafe: 0.68, museum: 0.85 };
    const classic = buildPlan(mlDistrict, forecast, { ...opts, budgetMin: 120, taste, isMlModelEnabled: false });
    const ml = buildPlan(mlDistrict, forecast, { ...opts, budgetMin: 120, taste, isMlModelEnabled: true });
    expect(classic.stops[0].poi.id).toBe("far-museum");
    expect(ml.stops[0].poi.id).toBe("close-cafe");
    expect(ml.stops[0].recommendationDetails?.usedMlModel).toBe(true);
  });

  it("chains multi-modal hops >2km apart within budget", () => {
    const wideDistrict: SeedDistrict = {
      ...district,
      pois: [
        poi("a", "cafe", { indoorness: 0.9, outdoorness: 0.1 }, 13.7400, 100.5700),
        poi("b", "museum", { indoorness: 0.9, outdoorness: 0.1 }, 13.7640, 100.5700), // ~2.67 km away
      ],
    };
    const plan = buildPlan(wideDistrict, forecast, {
      startHourIndex: 0,
      budgetMin: 200,
      start: { lat: 13.7400, lng: 100.5700 },
    });
    expect(plan.stops.map((s) => s.poi.id)).toEqual(["a", "b"]);
  });

  it("prefers confirmed-open places over unknown opening hours on tie", () => {
    const knownOpen = { ...poi("known-open", "cafe", { indoorness: 0.9, outdoorness: 0.1, confidence: 0.8 }), openingHoursRaw: "08:00-18:00" };
    const unknownHours = { ...poi("unknown-hours", "cafe", { indoorness: 0.9, outdoorness: 0.1, confidence: 0.8 }), openingHoursRaw: null };
    const plan = buildPlan({ ...district, pois: [unknownHours, knownOpen] }, forecast, {
      ...opts,
      budgetMin: 80,
    });
    expect(plan.stops).toHaveLength(1);
    expect(plan.stops[0].poi.id).toBe("known-open");
    expect(plan.stops[0].openStatus).toBe("open");
  });

  it("preserves forecast wall-clock hour label without UTC timezone shifting", () => {
    const offsetForecast = forecast.map((f, i) => ({
      ...f,
      hourISO: `2026-06-01T${String(9 + i).padStart(2, "0")}:00:00+07:00`,
    }));
    const plan = buildPlan(district, offsetForecast, opts);
    expect(plan.stops[0].arrivalLabel).toBe("09:00");
  });
});
