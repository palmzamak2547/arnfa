import { describe, expect, it } from "vitest";
import { districtMeta, loadDistrict, resolveDistrictKey } from "./districts";

describe("districts registry & province seeds", () => {
  it("resolves chonburi alias to chon-buri", () => {
    expect(resolveDistrictKey("chonburi")).toBe("chon-buri");
    expect(districtMeta("chonburi")?.key).toBe("chon-buri");
  });

  it("loads real OSM seed POIs for chiang-mai, phuket, and chonburi instead of 15-POI mock fallback", async () => {
    const [cm, pkt, cbi] = await Promise.all([
      loadDistrict("chiang-mai"),
      loadDistrict("phuket"),
      loadDistrict("chonburi"),
    ]);
    expect(cm.pois.length).toBeGreaterThan(200);
    expect(pkt.pois.length).toBeGreaterThan(200);
    expect(cbi.district).toBe("chon-buri");
    expect(cbi.pois.length).toBeGreaterThan(200);
  });
});
