import { describe, it, expect } from "vitest";
import { applyCrowdRows, learnConfidence, learnRain, evidence, type CrowdRow } from "./crowdApply";
import type { SeedDistrict, SeedPoi } from "@/lib/plan/buildPlan";

function poi(id: string, profile: Partial<SeedPoi["profile"]> = {}): SeedPoi {
  return {
    id, osmId: 1, name: id, nameTh: null, lat: 0, lng: 0, category: "cafe",
    openingHoursRaw: null, tags: {},
    profile: { outdoorness: 0.2, indoorness: 0.8, shade: 0.1, covered: 0.9, rainEnjoyment: 0.5, heatTolerance: 0.8, confidence: 0.5, ...profile },
  };
}
const district = (pois: SeedPoi[]): SeedDistrict => ({ district: "x", districtTh: "x", bbox: [0, 0, 0, 0], fetchedAt: "", count: pois.length, pois });
const row = (o: Partial<CrowdRow> & { poi_id: string }): CrowdRow => ({ n: 0, ok: 0, bad: 0, rain_ok: 0, rain_bad: 0, ...o });

describe("applyCrowdRows — the flywheel read-back", () => {
  it("no-ops with no rows", () => {
    const d = district([poi("a")]);
    expect(applyCrowdRows(d, null)).toBe(d);
    expect(applyCrowdRows(d, [])).toBe(d);
  });

  it("ignores POIs below the verdict threshold (n < 3)", () => {
    const d = district([poi("a")]);
    const out = applyCrowdRows(d, [row({ poi_id: "a", n: 2, ok: 2 })]);
    expect(out.pois[0].crowd).toBeUndefined();
  });

  it("raises confidence + attaches crowd for confirmed POIs", () => {
    const out = applyCrowdRows(district([poi("a", { confidence: 0.5 })]), [row({ poi_id: "a", n: 5, ok: 4, bad: 1 })]);
    expect(out.pois[0].crowd).toEqual({ n: 5, okRate: 0.8, rainN: 0, rainOkRate: null });
    expect(out.pois[0].profile.confidence).toBeGreaterThan(0.5);
    expect(out.pois[0].profile.confidence).toBeLessThanOrEqual(0.95);
  });

  it("LOWERS confidence when the crowd says the sky call was wrong (v1 only ever raised it)", () => {
    const out = applyCrowdRows(district([poi("a", { confidence: 0.9 })]), [row({ poi_id: "a", n: 12, ok: 1, bad: 11 })]);
    expect(out.pois[0].crowd?.okRate).toBeCloseTo(1 / 12, 5);
    expect(out.pois[0].profile.confidence).toBeLessThan(0.9);
    expect(out.pois[0].profile.confidence).toBeGreaterThanOrEqual(0.05);
  });

  it("keeps confidence inside the honest band [0.05, 0.95]", () => {
    const up = applyCrowdRows(district([poi("a", { confidence: 0.94 })]), [row({ poi_id: "a", n: 60, ok: 60 })]);
    expect(up.pois[0].profile.confidence).toBeLessThanOrEqual(0.95);
    const down = applyCrowdRows(district([poi("a", { confidence: 0.06 })]), [row({ poi_id: "a", n: 60, bad: 60 })]);
    expect(down.pois[0].profile.confidence).toBeGreaterThanOrEqual(0.05);
  });

  it("scales the confidence shift with evidence (a few votes can't flip a heuristic)", () => {
    const few = applyCrowdRows(district([poi("a")]), [row({ poi_id: "a", n: 3, ok: 3 })]);
    const many = applyCrowdRows(district([poi("a")]), [row({ poi_id: "a", n: 12, ok: 12 })]);
    expect(many.pois[0].profile.confidence).toBeGreaterThan(few.pois[0].profile.confidence);
    // an all-ok room of only 3 nudges ~+0.04; a full-strength room moves the full +0.15
    expect(few.pois[0].profile.confidence - 0.5).toBeLessThan(0.05);
    expect(many.pois[0].profile.confidence - 0.5).toBeCloseTo(0.15, 5);
  });

  it("nudges rainEnjoyment toward what visitors reported in the rain", () => {
    const base = district([poi("a", { rainEnjoyment: 0.5 })]);
    const goodInRain = applyCrowdRows(base, [row({ poi_id: "a", n: 5, ok: 5, rain_ok: 4 })]);
    expect(goodInRain.pois[0].profile.rainEnjoyment).toBeGreaterThan(0.5);
    expect(goodInRain.pois[0].crowd?.rainOkRate).toBe(1);
    const badInRain = applyCrowdRows(base, [row({ poi_id: "a", n: 5, bad: 5, rain_bad: 4 })]);
    expect(badInRain.pois[0].profile.rainEnjoyment).toBeLessThan(0.5);
    expect(badInRain.pois[0].crowd?.rainOkRate).toBe(0);
  });

  it("doesn't learn 'good in rain' from a single rain verdict (noise gate)", () => {
    const out = applyCrowdRows(district([poi("a", { rainEnjoyment: 0.5 })]), [row({ poi_id: "a", n: 3, ok: 2, bad: 1, rain_ok: 1 })]);
    expect(out.pois[0].profile.rainEnjoyment).toBe(0.5);
    expect(out.pois[0].crowd?.rainOkRate).toBeNull();
  });

  it("moves rainEnjoyment harder with more rain verdicts", () => {
    const base = district([poi("a", { rainEnjoyment: 0.2 })]);
    const few = applyCrowdRows(base, [row({ poi_id: "a", n: 5, ok: 5, rain_ok: 2 })]);
    const many = applyCrowdRows(base, [row({ poi_id: "a", n: 5, ok: 5, rain_ok: 6 })]);
    expect(many.pois[0].profile.rainEnjoyment).toBeGreaterThan(few.pois[0].profile.rainEnjoyment);
  });

  it("accept_swap/dismiss verdicts never dilute the ok-rate (they don't move the aggregate)", () => {
    const out = applyCrowdRows(district([poi("a")]), [row({ poi_id: "a", n: 10, ok: 3, bad: 3 })]);
    expect(out.pois[0].crowd?.okRate).toBe(0.5); // 3 ok of the 3+3 weather verdicts, not of n=10
  });

  it("never mutates the input profile (pure)", () => {
    const p = poi("a", { confidence: 0.5 });
    applyCrowdRows(district([p]), [row({ poi_id: "a", n: 5, ok: 5 })]);
    expect(p.profile.confidence).toBe(0.5);
    expect(p.crowd).toBeUndefined();
  });
});

describe("learnConfidence / learnRain / evidence — the pure primitives", () => {
  it("evidence ramps to 1 at FULL_STRENGTH_N verdicts", () => {
    expect(evidence(0)).toBe(0);
    expect(evidence(6)).toBeCloseTo(0.5, 5);
    expect(evidence(12)).toBe(1);
    expect(evidence(1000)).toBe(1);
  });

  it("a neutral room leaves the heuristic confidence untouched", () => {
    expect(learnConfidence(0.5, 0.5, 12)).toBe(0.5);
  });

  it("a unanimous room moves confidence the most (bounded)", () => {
    const up = learnConfidence(0.5, 1, 12);
    const down = learnConfidence(0.5, 0, 12);
    expect(up - 0.5).toBeCloseTo(0.15, 5);
    expect(0.5 - down).toBeCloseTo(0.15, 5);
  });

  it("learnRain is a no-op without rain verdicts", () => {
    expect(learnRain(0.7, null, 0)).toBe(0.7);
  });

  it("learnRain converges toward the rain verdict crowd", () => {
    expect(learnRain(0.5, 1, 6)).toBeCloseTo(0.75, 5);
    expect(learnRain(0.5, 0, 6)).toBeCloseTo(0.25, 5);
  });
});
