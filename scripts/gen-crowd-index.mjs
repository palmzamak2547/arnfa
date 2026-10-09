/**
 * gen-crowd-index — emit data/crowd-index.json: which POI ids belong to which area.
 *
 * The feedback flywheel is stored per POI (arnfa.poi_crowd), but /where ranks AREAS.
 * To show a crowd signal next to a ranked area we need poi → area membership without
 * loading ~19k POI records per request, so we bake a compact index at build time:
 *
 *   { "thonglor": [1234567, 7654321, ...], ... }   // ids as stored (exact poi_crowd.poi_id keys)
 *
 * Regenerate after seeding new districts: `npm run seed -- <area> && node scripts/gen-crowd-index.mjs`
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const seedDir = path.join(root, "data", "seed");
const outFile = path.join(root, "data", "crowd-index.json");

/** POI ids are "osm-<id>" — the numeric OSM id, sometimes prefixed with the element
 *  type ("osm-n123", "osm-w456"). Seed files used BOTH formats over time, so we keep
 *  the id EXACTLY as stored: the flywheel table keys on this exact string. */
function poiId(id) {
  return /^osm-(?:n|w|r)?\d+$/.test(String(id ?? "")) ? String(id) : null;
}

const files = fs.readdirSync(seedDir).filter((f) => f.endsWith(".json"));
const index = {};
let pois = 0;
let skipped = 0;

for (const file of files) {
  let district;
  try {
    district = JSON.parse(fs.readFileSync(path.join(seedDir, file), "utf8"));
  } catch (e) {
    console.warn(`skip ${file}: ${e.message}`);
    continue;
  }
  const key = district?.district;
  if (!key || !Array.isArray(district.pois)) continue;
  const ids = [];
  for (const p of district.pois) {
    const id = poiId(p?.id);
    if (id === null) {
      skipped += 1;
      continue;
    }
    ids.push(id); // a POI id may repeat across seed files; the consumer dedupes
  }
  if (ids.length) index[key] = ids;
  pois += ids.length;
}

fs.writeFileSync(outFile, JSON.stringify(index));
console.log(
  `crowd-index: ${Object.keys(index).length} areas · ${pois} POIs · ${skipped} non-osm ids skipped → ${path.relative(root, outFile)}`,
);
