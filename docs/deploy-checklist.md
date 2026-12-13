# Production deployment and rollback checklist (discovery-hybrid → main)

Production runs `main` on Vercel (www.paperpuffin.app) against the shared
Supabase project `kfckfrxhinaetbpgefnm`. Previews use the same database.
Migrations 0005 and 0006 are already applied; 0006b and 0006c are not.

Each step marked **[approval]** needs the owner's explicit go-ahead at the
time; an earlier approval does not carry over.

## 1. Before deploying

- [ ] **Human labels finished** (62 items) and scored:
      `node benchmark/compare-models.mjs <labelsDir>` and
      `node benchmark/review/agreement.mjs <labelsDir>`. Decision recorded on
      the assessment model.
- [ ] **[approval] Paid preview end-to-end test** of the new code with the
      chosen model (estimated $0.60–1.00 with Sonnet 5.5). The automated suite
      covers the logic with mocks, but these paths have not yet run against
      the real API and database:
      * onboarding look-back: 10 assessed immediately, the rest submitted as
        a batch under a second run, collected by a manual `finalize` call;
      * a spending-limit block on explain/guide (lower the preview's
        per-user limit to $0.05 for the test);
      * no `reserved` rows left in `ai_usage` afterwards.
      Re-approve one test account for the duration, then unapprove it.
- [ ] `npx vitest run`, `npx tsc --noEmit`, `npx eslint .` all clean on the
      exact commit to be merged.
- [ ] **Fresh backup** (docs/backup-strategy.md, strategy step 2): `node
      scripts/backup-logical.mjs` plus the auth export; check the manifest
      row counts against `select count(*)` for evaluations and profiles.
- [ ] **Production environment variables** (Vercel → Settings → Environment
      Variables, Production):
      * `SIGNAL_MODEL` — **[approval]** set to the chosen model
        (`claude-sonnet-5-5` provisionally). An env change applies to new
        deployments only, so set it before the deploy.
      * `SIGNAL_DAILY_AI_BUDGET_USD` (default $10) and
        `SIGNAL_USER_DAILY_AI_BUDGET_USD` (default $2): confirm for the pilot
        size. With Sonnet a new account's look-back is about $0.35.
      * `SIGNAL_RESTRICT_TO_EMAILS` must **not** be set in Production.
      * `CRON_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAILS`,
        `ANTHROPIC_API_KEY`, Supabase keys present.
- [ ] **Timing**: deploy outside 08:45–11:00 UTC (sweep 09:00, finalize
      10:30), so no run straddles two code versions.
- [ ] Note the current production deployment URL for rollback:
      `npx vercel ls paperpuffin --prod` (first row).

## 2. Deploy

- [ ] **[approval]** Open a pull request discovery-hybrid → main; merge
      once the checks above pass on its head commit (there is no CI in this
      repository; run them locally). Vercel builds and promotes production.
- [ ] Smoke test production (as an admin):
      `/login` 200; Home loads; Discover search returns results; explain one
      paper (about $0.02); a study guide; `/admin` cost report loads;
      `/api/cron/sweep` and `/api/cron/finalize` return 401 without the
      secret.
- [ ] `select count(*) from ai_usage where status = 'reserved'` returns 0
      a minute after the smoke test.
- [ ] **[approval] Apply 0006c** (new accounts default to smart briefings)
      only after the new code is live: take a backup, verify the hash
      `306079af…8816f3`, apply, check
      `select column_default from information_schema.columns where
      table_name = 'profiles' and column_name = 'digest_frequency'`.
- [ ] 0006b stays unapplied unless separately approved.

## 3. First 48 hours

- [ ] After 09:00 and 10:30 UTC: Vercel logs for `[paperpuffin:run]`
      `sweep`, `finalize`, `lookback-batched`, `batch-retry`, `budget`;
      no errors.
- [ ] `ai_usage` by day and workflow against the limits; no lingering
      `reserved` rows older than a day.
- [ ] Declined records: `select count(*) from evaluations where status =
      'failed' and error like 'declined%'` — expected near zero with
      Sonnet; a rise means the model or prompt needs attention, not a
      fallback.
- [ ] New accounts: their look-back shows 10 assessed and the batched rest
      as "Assessing N candidates" until the next finalize.

## 4. Rollback

**Application (minutes, no data change).** Promote the previous production
deployment: `npx vercel rollback <previous-deployment-url>` (or Vercel →
Deployments → Promote). Migrations 0005/0006 are additive and were verified
to work with the old code, so the schema stays.

Before or right after an application rollback, clean up state the old code
does not understand:

1. **Open look-back batch runs.** Old finalize only collects `scheduled`
   runs. Fail the new code's open onboarding batch runs so their pending
   records are retried by a later check:
   ```sql
   update evaluations set status = 'failed', error = 'network: rolled back before collection'
   where status = 'pending' and run_id in (
     select id from monitor_runs where mode = 'onboarding' and batch_id is not null and status = 'evaluating');
   update monitor_runs set status = 'failed', error = 'Rolled back before collection.', completed_at = now()
   where mode = 'onboarding' and batch_id is not null and status = 'evaluating';
   ```
   (Their batches still finish at Anthropic and are billed; the results are
   simply not collected.)
2. **Spending reservations.** Old code sums every `ai_usage` row, so
   delete leftover estimates: `delete from ai_usage where status = 'reserved';`
3. **If 0006c was applied**: old code has no "smart" briefings and its
   Briefings page fails for such accounts. First
   `alter table public.profiles alter column digest_frequency set default 'daily';`
   then **[approval]** decide what to do with accounts already set to
   `smart` (switching them to `daily` changes their email cadence).

**Model only.** Change `SIGNAL_MODEL` in Vercel and redeploy (env changes
need a new deployment). No data changes.

**Database (last resort, data corruption only).** Restore from the most
recent backup (docs/backup-strategy.md, "How to restore"). On the free plan there is no
platform backup, so only the logical backup exists; restoring it replaces
everything written since it was taken.
