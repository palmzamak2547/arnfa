/**
 * weatherFit() — pure function, no I/O, no React. Heart of Arnfa's decision engine.
 * Spec: projects/arnfa/02-architecture.md § Core algorithm
 */

export type PoiProfile = {
  outdoorness: number;
  indoorness: number;
  shade: number;
  covered: number;
  rainEnjoyment: number;
  heatTolerance: number;
  confidence: number;
};

export type SlotForecast = {
  hourISO: string;
  rainProb: number;
  rainIntensity: number;
  heatIndex: number;
};

export type FitResult = {
  fit: number;
  exposure: number;
  rainRisk: number;
  heatRisk: number;
  indoorBoost: number;
  reason: string;
};

const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));

/**
 * fit = 1
 *     - rainExposure × rainRisk × (1 - rainEnjoyment) // outdoor + rain = drop (covered shelters help)
 *     - exposure × heatRisk × (1 - heatTolerance)       // outdoor + heat = drop
 *     + indoorness × rainRisk × rainEnjoyment × 0.6     // indoor BETTER in rain
 *     + coolingBoost                                    // AC / indoor BETTER in extreme heat
 */
export function weatherFit(p: PoiProfile, f: SlotForecast): FitResult {
  const exposure = p.outdoorness * (1 - p.shade * 0.5);
  const rainExposure = p.outdoorness * (1 - p.covered * 0.6);
  const effectiveIntensity = Math.max(
    f.rainIntensity,
    f.rainProb >= 0.65 ? 0.45 : f.rainProb >= 0.4 ? 0.25 : 0,
  );
  const rainRisk = f.rainProb >= 0.25
    ? f.rainProb * (0.4 + 0.6 * effectiveIntensity)
    : f.rainProb * f.rainIntensity;
  const heatRisk = f.heatIndex;
  const indoorBoost = p.indoorness * rainRisk * p.rainEnjoyment * 0.6;
  const coolingBoost =
    heatRisk >= 0.6 && p.indoorness >= 0.6
      ? p.indoorness * heatRisk * p.heatTolerance * 0.16
      : 0;

  const fit = clamp(
    1
    - rainExposure * rainRisk * (1 - p.rainEnjoyment)
    - exposure * heatRisk * (1 - p.heatTolerance)
    + indoorBoost
    + coolingBoost
  );

  return {
    fit,
    exposure,
    rainRisk,
    heatRisk,
    indoorBoost,
    reason: explainFit(p, f, { exposure, rainExposure, rainRisk, heatRisk, indoorBoost, coolingBoost }),
  };
}

function explainFit(
  p: PoiProfile,
  f: SlotForecast,
  s: { exposure: number; rainExposure: number; rainRisk: number; heatRisk: number; indoorBoost: number; coolingBoost: number },
): string {
  if (s.indoorBoost > 0.2) return `ในร่มแบบดีตอนฝน — น่าจะใช่ที่หลบฝน ${Math.round(f.rainProb * 100)}%`;
  if (s.rainExposure > 0.45 && s.rainRisk > 0.28) return `กลางแจ้ง × โอกาสฝน ${Math.round(f.rainProb * 100)}% — เสี่ยง`;
  if (p.covered >= 0.7 && p.outdoorness >= 0.3 && s.rainRisk > 0.28) return `มีหลังคากันฝนพอหลบได้ (${Math.round(f.rainProb * 100)}%)`;
  if (s.coolingBoost > 0.08) return `ในร่มแอร์เย็น — หลบร้อนช่วงพีคดี`;
  if (s.exposure > 0.5 && s.heatRisk > 0.6) return `กลางแจ้ง × ร้อนจัด — ทนได้ถ้ามีร่ม/ลม`;
  if (p.indoorness > 0.6 && s.rainRisk < 0.2 && s.heatRisk < 0.4) return `ในร่ม แต่ฟ้าเปิด — ออกข้างนอกได้ก่อน`;
  if (p.outdoorness > 0.6 && s.rainRisk < 0.15 && s.heatRisk < 0.5) return `ฟ้าใส กลางแจ้งโอเค`;
  return `ฟ้าเป็นกลาง — ขึ้นกับ taste`;
}

export type ScoreInputs = {
  interest: number;
  fit: number;
  isOpenAt: 0 | 1;
  reachable: 0 | 1;
  proximityBoost: number;
  confidence: number;
};

export function finalScore(s: ScoreInputs): number {
  return s.interest * clamp(s.fit) * s.isOpenAt * s.reachable * s.proximityBoost * s.confidence;
}
