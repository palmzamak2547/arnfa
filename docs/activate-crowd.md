# Activating the feedback flywheel (the moat) — runbook

> Everything below is code-free: the flywheel (`record_feedback` → `arnfa.feedback` +
> `arnfa.poi_crowd` → `crowdApply` read-back) is written, tested, and wired into
> `/plan`, `/api/plan`, and `/api/ask`. It is **inert** until the DB migration is
> applied AND the build flag is set. Until then the app silently degrades to seed
> profiles only — the loop lives but never turns.

## Why it's off

- `lib/poi/crowdEnabled.ts` reads `NEXT_PUBLIC_ARNFA_CROWD === "1"`.
- Both `lib/supabase/client.ts` (`getSupabase`) and `lib/supabase/server.ts`
  (`getServerSupabase`) return `null` unless `NEXT_PUBLIC_SUPABASE_URL` +
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` are set.
- Today `.env.local` has neither → `recordFeedback` no-ops and `overlayCrowd`
  returns the district untouched. Production needs the same three env vars.

## Steps (≈10 minutes)

1. **Verify the Supabase project** (the `arnfa` schema in the miracle-investment DB
   per `lib/supabase/client.ts`). In the SQL editor run:

   ```sql
   select table_name from information_schema.tables
   where table_schema = 'arnfa' order by table_name;
   ```

   Expect: `poi`, `poi_weather_profile`, `user_taste`, `trip`, `trip_stop`,
   `feedback`, `poi_crowd`. If `poi_crowd` (or the others) are missing, apply the
   migrations in order:

   ```bash
   supabase/migrations/arnfa_0001_init_schema.sql
   supabase/migrations/arnfa_0002_deals.sql
   supabase/migrations/arnfa_0003_crowd.sql   # ← the flywheel (poi_crowd + record_feedback RPC)
   supabase/migrations/arnfa_0004_lock_merchant_lead.sql
   supabase/migrations/arnfa_0005_shared_links.sql
   supabase/migrations/arnfa_0006_budget.sql
   ```

   (`0003` is safe to re-run — `create table if not exists` + `create or replace`.)

2. **Confirm the RPC exists** — the write path is `sb.rpc("record_feedback", …)`:

   ```sql
   select routine_name from information_schema.routines
   where routine_schema = 'arnfa' and routine_name = 'record_feedback';
   ```

3. **Set the three production env vars in Vercel** (Settings → Environment Variables):

   | var | value | note |
   |---|---|---|
   | `NEXT_PUBLIC_SUPABASE_URL` | `https://<project>.supabase.co` | already likely present for trips/auth |
   | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | anon public key | same |
   | `NEXT_PUBLIC_ARNFA_CROWD` | `1` | the flywheel switch — **inlined at build time, a redeploy is required** |

4. **Redeploy** (`vercel --prod` or push to main).

5. **Smoke test** (signed-out): open `/plan?area=thonglor`, wait for a stop card,
   press 👍 under "ฟ้าตรงไหมตรงนี้?" — you should see "ขอบคุณ — Arnfah ฉลาดขึ้นอีกนิดแล้ว".
   Then check the aggregate moved:

   ```sql
   select poi_id, n, ok, bad, rain_ok, rain_bad, updated_at
   from arnfa.poi_crowd order by updated_at desc limit 5;
   ```

   And that the stop now carries the chip "เรียนรู้จาก N ครั้ง" on the next plan.

## Anti-gaming note (already in code)

- Raw events stay private in `arnfa.feedback` (RLS: insert-only for anon).
- `arnfa.poi_crowd` is written only by the `security definer` RPC, so a client
  can't forge counts.
- **New:** one verdict per device per POI (`lib/plan/feedback.ts` →
  `castFeedback`/localStorage guard), so one user can't out-shout the crowd.
  A server-side guard needs auth (Phase 2).

## If it still doesn't move

- The console: any `record_feedback` 404/`function not found` means step 1–2
  hasn't been applied to the project the deployment actually points at.
- No chip on a stop = `stop.poi.crowd` is undefined → either the flag/env is off
  (check `view-source` for the flag) or `n < 3` for that POI. Both are correct
  behaviour, not bugs.
