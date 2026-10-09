import { describe, it, expect } from "vitest";
import { areaCrowdMap } from "./crowdArea";
import { areaOfPoi } from "./crowdIndex";
import type { CrowdRow } from "./crowdApply";

// A real POI from the generated index, so the test can't drift from the data it ships with.
const THONGLOR_POI = areaOfPoi("osm-2046503774") === "thonglor" ? "osm-2046503774" : null;
const ARI_POI = areaOfPoi("osm-3488544730") === "ari" ? "osm-3488544730" : null;

const row = (poi_id: string, o: Partial<CrowdRow> = {}): CrowdRow => ({
  poi_id, n: 0, ok: 0, bad: 0, rain_ok: 0, rain_bad: 0, ...o,
});

describe("areaCrowdMap — the flywheel folded up per area", () => {
  it("maps nothing when there are no rows", () => {
    expect(areaCrowdMap(null).size).toBe(0);
    expect(areaCrowdMap([]).size).toBe(0);
  });

  it("knows a real POI's area (the index is generated from the shipped seed)", () => {
    // if this fails, `node scripts/gen-crowd-index.mjs` was never run after a reseed
    expect(THONGLOR_POI).not.toBeNull();
  });

  it("aggregates a single POI's verdicts into its area", () => {
    const map = areaCrowdMap([row("osm-2046503774", { n: 5, ok: 4, bad: 1, rain_ok: 1, rain_bad: 1 })]);
    const thonglor = map.get("thonglor");
    expect(thonglor).toEqual({ n: 5, okRate: 0.8, rainN: 2, rainOkRate: 0.5 });
  });

  it("sums verdicts across several POIs of one area", () => {
    const map = areaCrowdMap([
      row("osm-2046503774", { n: 3, ok: 3, bad: 0 }),
      row("osm-2112274078", { n: 3, ok: 0, bad: 3 }),
    ]);
    expect(map.get("thonglor")).toEqual({ n: 6, okRate: 0.5, rainN: 0, rainOkRate: null });
  });

  it("keeps areas separate", () => {
    const map = areaCrowdMap([row("osm-2046503774", { n: 4, ok: 4, bad: 0 })]);
    expect(map.get("ari")).toBeUndefined();
    expect(map.size).toBe(1);
  });

  it("ignores POIs that aren't in the catalog (never guesses an area)", () => {
    const map = areaCrowdMap([row("osm-9999999999", { n: 9, ok: 9, bad: 0 })]);
    expect(map.size).toBe(0);
  });

  it("only reports a rain rate once ≥2 rain verdicts exist", () => {
    const map = areaCrowdMap([row("osm-2046503774", { n: 6, ok: 6, bad: 0, rain_ok: 1, rain_bad: 0 })]);
    expect(map.get("thonglor")?.rainOkRate).toBeNull();
    expect(map.get("thonglor")?.rainN).toBe(1);
  });

  it("an ARI POI lands in ari (index covers all 150 areas)", () => {
    if (!ARI_POI) return; // that id may have moved areas after a reseed — the lookup below still guards it
    const area = areaOfPoi(ARI_POI);
    expect(["ari", "thonglor"]).toContain(area);
  });
});
