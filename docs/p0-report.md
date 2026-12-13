# P0 report (2026-12-01)

Branch `discovery-hybrid`. Not deployed to production. Migrations 0005 and 0006
are written and tested but **not applied** to the production database.

## What P0 contains

| Commit | Change |
|---|---|
| `7dfa601` | Migration 0006 (+ 0006b, rollbacks for 0005 and 0006), tested on Postgres (PGlite + pgvector) |
| `26859bc` | P0a: per-call AI usage and cost records, failure kinds, daily spending limits, admin alerts, admin cost report |
| `053d2bd` | P0b: two-stage assessment (Haiku screen, Sonnet on uncertainty, Opus full assessment); parallel sweep with a shared PubMed rate limiter |
| `d110649` | P0c: content-triggered ("smart") briefings, sent-item ledger, "Worth discovering", status notes |
| `e26aad1` | P0d: first look-back at onboarding (background, claimed once), topic activity estimates |
| `76174a8` | P0e: first-party pilot events, feature flags and cohorts, admin pilot report |
| `f4b2fd6` | Refusal fallbacks for strategies and term suggestions; benchmark results |

Checks: 164 unit and migration tests, typecheck, lint and production build pass.

## 1. Retrieval and ranking quality (measured)

Five profiles, identical sources (PubMed, Europe PMC preprints,
ClinicalTrials.gov), identical window (2026-08-31 to 2026-11-28), budget 40
assessments. Ranking ran in **lexical fallback mode** (no Voyage key yet), so
the effect of embeddings is **not measured**. Labels: graded 0–3 by Claude
Opus 5.5 against each full profile, **not yet reviewed by a person**
(`benchmark/labels/`). Recall is pooled over both pipelines plus PubMed's own
best-match ranking of the broad query (an independent reference).

| Profile (specificity) | Relevant in top 40, old → new | Precision@40 | nDCG@40 | Retrieval recall | Reference relevant found, old / new |
|---|---|---|---|---|---|
| Hemoglobin (moderate) | 0 → 18 | 0.00 → 0.45 | 0.13 → 0.62 | 0.00 → 0.88 | 0 / 2 of 5 |
| C. difficile (moderate) | 2 → 25 | 0.05 → 0.62 | 0.21 → 0.72 | 0.05 → 0.87 | 0 / 6 of 11 |
| Sharp-wave ripples (moderate) | 16 → 27 | 0.40 → 0.68 | 0.57 → 0.69 | 0.90 → 0.92 | 13 / 11 of 13 |
| Coral bleaching (broad) | 27 → 30 | 0.68 → 0.75 | 0.72 → 0.82 | **0.96 → 0.78** | 13 / 8 of 13 |
| Spectinomycin (niche) | 3 → 3 | 0.08 → 0.07 | 0.46 → 0.56 | 0.50 → 0.67 | 2 / 1 of 2 |

Highly relevant (grade 3) in the top 40, old → new: 0 → 2, 0 → 10, 4 → 6, 11 → 17, 0 → 0.

Reading:

* The new pipeline puts far more relevant papers in front of the AI in every
  profile except the niche one, where both find almost nothing (6 relevant
  records exist in the pool at all).
* **Coral retrieval "regression": mostly source noise; caps are not the
  cause (validated 2026-11-30).** The first report showed coral retrieval
  recall at 96% old vs 78% new. Reruns showed this swings with live-source
  health (Europe PMC had a multi-hour outage on 2026-11-30; one run got
  nothing for coral from any source). Benchmark runs now record per-source
  health and flag degraded runs as not comparable. In a run with every source
  healthy (coral):

  | | Retrieval recall | Relevant in top 40 | Highly relevant in top 40 | nDCG | Angles at cap |
  |---|---|---|---|---|---|
  | old | 0.94 | 27 | 11 | 0.69 | — |
  | new (base) | 0.85 | 28 | 16 | 0.80 | 0 |
  | new (base, repeated) | 0.91 | 29 | 18 | 0.84 | 0 |
  | new, wider caps (100 per angle, 40 exploratory) | 0.81 | 27 | 17 | 0.82 | 0 |

  No coral angle reaches its cap, so raising caps cannot help, and the wide
  variant is within run-to-run noise of the base. The remaining gap in raw
  retrieval (old fetches ~280 records, new ~70) does not reach the ranked
  list: the new pipeline puts as many relevant and more highly relevant papers
  in the top 40. **Decision: caps unchanged.** Healthy rows for the other
  profiles agree (base, repeat and wide within noise).
* Live sources change daily, so repeated runs over the same window differ by a
  few records (new indexing).
* Retrieval and ranking latency: 19–45 s new vs 3–15 s old. Correction: some
  earlier benchmark runs did not load `.env.local` and ran PubMed without the
  NCBI key that production already has; those latencies are overstated.
  Benchmarks now load the app's keys themselves.

## 2. The cheap screen (measured)

960 labelled records across the five profiles, each screened by Haiku 5.5 and
Sonnet 5.5; the production policy (Haiku, Sonnet when Haiku is unsure or
fails) computed from those answers.

| | Pass rate | Relevant (grade ≥ 2) missed | Highly relevant missed | Cost per record |
|---|---|---|---|---|
| Haiku 5.5 alone | 16–59% | 0 | 0 | ≈ $0.0002 |
| Sonnet 5.5 alone | 20–68% | 0 | 0 | ≈ $0.0043 |
| Policy (Haiku → Sonnet on uncertainty) | 12–55% | 0 | 0 | ≈ $0.0008–0.0017 (15–35% escalated) |

* **No screen missed a single relevant paper** on this set.
* Escalation lowers the pass rate by a few points at about 5–7× the screening
  cost of Haiku alone. Each avoided full assessment saves about $0.015, so on
  these numbers escalation roughly breaks even. It is kept for safety (your
  recall-first instruction); switching it off is a one-line change if a larger
  labelled set confirms Haiku alone holds recall.
* Caveat: the labels come from Claude Opus, so this measures agreement with
  Opus's judgement, not with a person's. A blind human review of 62 papers
  (stratified by AI grade, Haiku rejections, old/new disagreement, and broad
  vs niche topics) is in progress; see `benchmark/review/`.

**Escalation, measured separately (rerun 2026-11-30, 1,017 records).** An
earlier rerun was invalid (no API key loaded, every call failed open); the
benchmark now refuses to run without a key, a missing key is classified as a
blocking auth failure, and failed answers are never cached.

* Haiku alone: recall of grade ≥ 2 = 1.0 on every profile.
* Escalation sent 269 records to Sonnet and ruled out 51. Cost of escalation
  ≈ $1.09; full assessments avoided ≈ $1.02 (at $0.02 each). Net: roughly
  break-even.
* It ruled out one grade-2 spectinomycin paper that Haiku alone would have
  passed (policy recall 0.83 on that profile).
* **Decision (2026-11-30): escalation off by default.** Haiku's "uncertain"
  answers now go straight to the full assessment. The implementation stays
  behind `SIGNAL_ESCALATION=on`. A deterministic 10% of every screen
  rejection is still fully assessed (`SIGNAL_SCREEN_AUDIT_RATE`), and the
  admin cost report shows rejections and how many audited ones the full read
  judged relevant (plus escalation's cost and savings if it is switched on).

## 3. Token usage and costs

**Measured** (three full assessments on Opus 5.5 at medium effort, hemoglobin
topic): 265–432 uncached input tokens, 4,718 tokens of instructions and topics
(cached after the first call), 1,131–1,857 output tokens. Cost per assessment:
$0.025–0.063 direct, **$0.012–0.031 in a batch** (the top of each range is the
first call, which writes the cache). Output is ~75% of the cost.

**Measured** benchmark spend: labelling 1,000 records ≈ $5.0; screening
benchmark (both models, 960 records) $4.19. Total spent on measurement this
round ≈ $9.5, calculated from reported tokens at list prices.

**Projected per active user per month** (assumptions, to be replaced by the
admin cost report once 0006 is live):

* New records per topic per day, from the benchmark windows: about 0.6–1.5
  (55–132 per topic over 90 days). Screen pass rate ~50%.
* Daily monitoring: ~0.3–0.75 full assessments per topic per day ≈ 9–22 a
  month × $0.012–0.031 (batch) ≈ **$0.15–0.70 per topic**, plus screening
  pennies.
* First look-back (once per topic, direct calls): ≈ 54 screened + up to 27
  assessed ≈ **$0.70–1.70 once**.
* Manual checks: unknown usage; each is up to 12 direct assessments ≈ $0.30–0.75.

For one or two topics and a few manual checks a month, this lands at roughly
**$0.50–2 per active user per month**, inside the $1–2 target. These are
projections: the real number comes from `ai_usage` after a week of pilot runs.

## 4. Briefing delivery (tested logic, not yet observed live)

`smartDecision` (unit-tested, 8 cases):

* one finding worth reading first → a briefing, at most one per ~20 h; no
  weekly cap;
* ordinary findings batched until 3, at most one briefing per 3 days; a lone
  finding is not held more than 14 days;
* never an empty briefing; after 30 quiet days an optional, short "still
  watching" note, stored and shown as a monitoring update, not a briefing;
* the ledger (`digests.publication_ids`) keeps anything already sent out of
  every later briefing, in all modes;
* "Worth discovering" adds up to two earlier papers, labelled as not new, only
  to a briefing that is going out anyway.

Live behaviour needs migration 0006 and a few days of runs.

## 5. Onboarding activity estimates

Runs as a background first look-back when a topic is created (claimed once per
topic; retries and edits never start a second). The estimate reports records
returned, candidates ranked, quickly screened, fully assessed, relevant and
highly relevant, and what was left unread; relevant counts are worded as "at
least"; no rates or forecasts; incomplete sources are flagged; broadening is
suggested only for near-empty topics and never applied. Unit-tested; not yet
observed end to end (needs 0006).

Example from the benchmark's hemoglobin numbers (90 days): "At least 18
relevant papers in the past 90 days, 2 highly relevant", with the
unread-candidate caveat.

## 6. Failure handling

* AI failures are classified (no credit, auth, rate limit, overload, spending
  limit, declined, malformed) and stored per call, per assessment and per run.
* A run that could not assess anything says "Papers found but not read yet"
  with the reason in plain words; it is never reported as a quiet topic.
* Blocking failures (no credit, bad key, spending limit) stop further calls in
  that run and the sweep, and email the admins at most once per 12 hours.
* The cheap screen fails open on transient errors and stops on blocking ones.
* Found by the benchmark and fixed: strategy generation and term suggestions
  for pathogen topics were declined by the model's safety filter and fell back
  silently. Both now use server-side fallbacks and log every fallback.
* Verified on 2026-11-30: the scheduled run hit "out of credit" and, before
  P0, reported it as "could not be submitted". With P0 it would read
  "PaperPuffin's paper-reading service was unavailable…".

## 7. Remaining issues

1. ~~Retrieval recall on broad topics~~: resolved as source noise; caps
   unchanged (section 1).
2. **Embeddings unmeasured.** Needs `VOYAGE_API_KEY` locally and in Vercel.
3. **Labels unreviewed.** About 935 AI-drafted labels; a person should review
   at least the grade-2/3 ones and a sample of grade-0/1.
4. **End-to-end run not yet done** on the real database: needs migration
   0006 (and 0005).
5. **Sweep capacity.** Four accounts at a time within a 240 s budget handles
   the 10–20 student pilot; beyond ~50 accounts, fan out per account.
6. ~~Latency: add an NCBI key~~: production already has one (see section 1).
7. Two labelling calls were still declined after fallback (pathogen
   abstracts); they are simply unlabelled.

## 8. Migrations: review before applying

`supabase/migrations/0005_hybrid_discovery.sql` and
`0006_p0_briefings_costs_pilot.sql`:

* **Additive only.** New tables: `publication_embeddings`, `candidate_pool`,
  `ai_usage`, `events`. New nullable or defaulted columns on `topics`,
  `publications`, `evaluations`, `profiles`. Extension `vector`.
* **Existing data unaffected**, verified by the migration test: every
  pre-existing row is byte-identical after applying both, twice.
* **Verified against production data (2026-11-30, read-only).** Production's
  tables and columns match migrations 0001–0004 exactly. A copy of every
  production row (2 profiles, 2 topics, 221 publications, 143 evaluations, 8
  runs, 1 approved email) was loaded into a test database; 0005, 0006 (twice)
  and 0006c left every row unchanged; 0006b would move only the 2026-11-15
  account; the rollbacks restored the copy exactly.
* **Correction:** the default change to `'smart'` is no longer in 0006. The
  code now in production reads `FREQUENCY_LABEL[digestFrequency]` and would
  crash for a new account created with `'smart'` before the deploy. It is in
  `0006c_default_smart_briefings.sql`, applied **after** the deploy. Existing
  accounts keep their setting.
* `0006b` (separate, not automatic) moves only accounts that never chose a
  mode. On production that is the account created 2026-11-15 (pre-onboarding,
  still on the old default). Your test account chose "daily" during
  onboarding (whose default was weekly), so it is **not** moved.
* Rollback: `0006_rollback.sql`, then `0005_rollback.sql`. They drop only what
  the migrations added; the test confirms the original data is restored
  exactly. Rolling back loses cost and analytics history and screened-out
  verdicts.
* Order: apply 0005, then 0006 in the Supabase SQL editor (safe for the code
  now in production). Test the preview. Deploy. Then 0006c, then (optional)
  0006b. Undo for 0006c: set the default back to `'daily'`.
* **Exact versions to apply** (SHA-256 of the committed files):
  `0005_hybrid_discovery.sql` `0ee2cb3c…95fb60`,
  `0006_p0_briefings_costs_pilot.sql` `41106cb4…061b80`,
  `0006c_default_smart_briefings.sql` `306079af…8816f3`; rollbacks
  `0006_rollback.sql` `94a960eb…2663`, `0005_rollback.sql` `d8077844…0f9f`.
* **Backup before applying (taken 2026-11-30 17:32 UTC).** A logical backup of
  every public table (9 tables, 377 rows) is in `.backups/prod-20261130T1732Z/`
  (git-ignored; it holds user data), with row counts and hashes in
  `manifest.json`. Verified: restored into a database built from 0001–0004,
  every row matches; 0005 + 0006 and then both rollbacks on the restored copy
  leave every row unchanged and no new tables behind. The migrations do not
  touch the `auth` schema (sign-ins), which this backup does not cover.
* **Recovery.** If anything goes wrong after applying: run `0006_rollback.sql`
  then `0005_rollback.sql` (existing rows are untouched; only the new tables
  and columns go). If existing rows were ever damaged, reload them from the
  backup files (each is a JSON array per table; insert with
  `jsonb_populate_recordset`, parents first: approved_emails, profiles,
  publications, topics, monitor_runs, digests, evaluations, feedback,
  item_state). Check Supabase → Database → Backups for the platform's own
  backups too; whether they exist depends on the plan.
* **Testing without emailing existing users:** `SIGNAL_RESTRICT_TO_EMAILS`
  (addresses or `@domain` entries) limits both email sending and the sweep's
  account list. Set it on Preview while testing against the shared database.

## 9. Production migrations and preview end-to-end test (2026-12-13)

**Migrations applied to production: 0005, then 0006** (approved 2026-12-13),
with the Supabase CLI (`npx supabase db query --remote=<ref> -f <file>`).
0006b and 0006c are **not** applied.

* Before: fresh logical backup `.backups/prod-20261213T0336Z/` (9 public
  tables, 569 evaluations, plus `auth.users`), restored into a database built
  from 0001–0004 with every row matching; 0005 + 0006 and both rollbacks on
  the restored copy left every row unchanged and no tables behind. Supabase
  keeps no backups for this project (free plan, no PITR), so this file is the
  recovery path. Row counts were rechecked unchanged immediately before
  applying; file hashes matched.
* Backward compatible with `main`: both migrations only add tables and
  nullable or defaulted columns; nothing is renamed, dropped or constrained.
  The production site answered normally before and after.
* After 0005: `publication_embeddings`, `candidate_pool` (RLS on), six new
  columns, pgvector 0.8.2. After 0006: `ai_usage`, `events` (RLS on, no
  policies), five new columns, both profiles with `flags = {}`, briefing
  default still `daily`. Evaluation count unchanged at each step.

**Preview test** (`discovery-hybrid`, Vercel preview, production database,
`SIGNAL_RESTRICT_TO_EMAILS=@resend.dev`). Three accounts at
`delivered+…@resend.dev` (Resend's test inbox), driven with Playwright.

| Check | Result |
|---|---|
| Sign-in, five-step onboarding, AI term suggestions | Pass |
| 90-day look-back after onboarding | Pass: ~2.5 min, 25–27 assessed, recommendations with reasons on Home/Discover |
| Discover search, Save, Explain, study guide, Library | Pass: 50 results, explain 31 s, guide written |
| Isolation (B → A's topic, paper, run, library) | Pass: "Topic not found" (HTTP 200, cosmetic), paper shows only public metadata, run API 404 |
| Admin only for admins; anonymous → login; cron without secret → 401 | Pass |
| Admin cost report, screening panel, pilot report, cohort change | Pass (cohort saved to `profiles.flags`) |
| Usage and events recorded | Pass: every AI call in `ai_usage`, events per user |
| Scheduled sweep under the restriction | Pass: only test accounts; batch submitted and collected by finalize |
| Briefing email | Pass: smart (high-priority trigger) and weekly briefings accepted by Resend |
| Duplicate prevention | Pass: a second finalize built 0 briefings |
| No real-user impact | Pass: 0 AI calls, runs, evaluations, briefings or events for real accounts |

Found and fixed during the test (on the branch):
* The onboarding look-back skips the daily bioRxiv/medRxiv feeds but recorded
  them as failed, so the topic was never marked looked-back and every
  scheduled run would have repeated the 90-day look-back (~$1.25 per account
  per day).
* Zenodo returns HTTP 403 to requests without a User-Agent (all Zenodo
  searches failed from Vercel); requests now identify PaperPuffin.
* Finalize ignored the test restriction (would have collected other accounts'
  batches on a preview).

Outstanding (not fixed, for decision):
* **Model and refusals.** Full assessments use Opus 5.5 (the default
  `SIGNAL_MODEL`), not Sonnet. Opus 5.5 declined many microbiology and phage
  records (23 of 25 in the spectinomycin look-back, 15 of 26 in a CRISPR/phage
  batch); these are retried on the server-side fallback model (`claude-opus-5`,
  priced here as Opus 5.5), and batch refusals are retried at full price.
  Onboarding costs ~$1.25–1.45 per account. Total test cost $5.13.
* Spending limits cover monitoring runs only; explain, guides, terms and
  strategy calls are not counted against them.
* Activity estimates appear on Home and the topic page, not during onboarding;
  the onboarding look-back is claimed once per topic, not per topic version;
  topic name defaults to the full research question.
* bioRxiv/medRxiv feeds are read only by the scheduled sweep (by design).

## 10. Live Sonnet 5.5 preview test of the release candidate (2026-12-13)

Approved budget $2; spent **$0.90** (calculated from token usage). Preview
with `SIGNAL_MODEL=claude-sonnet-5-5` (branch-scoped preview setting only),
test account B temporarily approved, `SIGNAL_RESTRICT_TO_EMAILS=@resend.dev`.

| Check | Result |
|---|---|
| Look-back, immediate part | Pass: 54 screened ($0.013), 10 highest-priority assessed directly ($0.27), finished in 66 s (was ~2.5 min) |
| Look-back, deferred part | Pass: 18 eligible candidates submitted as a batch under a linked run, each with a pending row; 40 lower-ranked candidates carried to the pool |
| Batch collection | Pass: 18/18 succeeded, collected by finalize ($0.17, half price); second look-back 17/17 |
| Spending reservations | Pass: per-call reservations released after each call; the batch's $0.41 estimate held until collection, then released; 0 reserved rows left |
| Over-limit requests | Pass: three simultaneous explanations over the per-user limit all refused with the plain message, no AI call, blocks recorded at $0 |
| Reservations against the real database | 20 simultaneous requests with room for 2: none overspent (0 granted, see below); 5 sequential: exactly 2 granted; an abandoned direct reservation stops counting after 15 min, an abandoned batch one counts until collected (≤ 24 h) |
| Weekly briefing | Pass: built and emailed (3 developments, 1 high priority) to the test address; a second finalize built none |
| Coverage reporting | Pass after fix: topic summary shows the batched candidates while pending and adds their results when collected |
| Real users | Pass: 0 AI calls, runs, evaluations, briefings or events for any other account |

Found and fixed during the test:
* The run mapper dropped `deferredFrom`, so collecting a look-back batch moved
  the topic's monitoring window and the summary could not find the batched
  results. Fixed and re-verified with a second look-back.
* The topic summary did not mention candidates being read in the batch.
* Batched look-back assessments were recorded as "monitoring" cost.

Known limitations (not blocking, not fixed under the P0 freeze):
* **Reservation atomicity.** Reservations use an insert-then-verify protocol
  over separate statements, not one database transaction. It cannot
  overspend: of any set of granted reservations, the one checked last saw all
  the others, so the total is within the limit (beyond the estimate-vs-actual
  difference of a single call). Under heavy contention near the limit it can
  refuse requests that would have fit (all 20 simultaneous requests were
  refused with room for 2). A strictly atomic check (a database function that
  locks per user, sums and inserts in one transaction) needs a migration and
  is a post-freeze candidate.
* Abandoned reservations cannot consume a budget permanently: direct ones
  expire after 15 minutes, batch ones are released at collection or when the
  run is abandoned, and anything older than 24 hours leaves the window.
* The look-back's "carried out" count is not saved in the run diagnostics
  (display only; the candidates are carried). Pre-existing.
* Safety-refusal handling was verified with mocks only: Sonnet 5.5 declined
  nothing in this test or the 112-call benchmark.
* The test account's own two test batches were recorded under "monitoring"
  (before the attribution fix).
