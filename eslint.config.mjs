import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // These React Compiler rules (eslint-plugin-react-hooks v7) flag patterns that run
    // correctly today: setState inside effects, Date.now() during render, and memo the
    // compiler can't preserve. This app doesn't enable the React Compiler, and fixing them
    // means reworking component logic, not a mechanical change. Keep them visible as
    // warnings so CI can gate on every other rule.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Non-Next Python / research / generated directories:
    "transdim/**",
    "road_modeling/**",
    "geogami/**",
    "travel_mode_choice/**",
    "scratch/**",
    "scripts/**",
    "public/sw.js",
  ]),
]);

export default eslintConfig;
