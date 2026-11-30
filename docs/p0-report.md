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
* **Retrieval recall regresses on broad fields.** For coral, the old single OR
  query retrieved 96% of the pooled relevant records and the new angles 78%;
  PubMed's best-match list found 5 relevant coral papers the new searches
  missed. The old pipeline then could not get most of them into its top 40
  (candidate recall 0.55 vs 0.61), but the gap in retrieval is real. Likely
  fix: raise the per-angle limit (40) and the exploratory limit (25) for broad
  topics; this costs API calls, not AI. Not yet tested.
* Live sources change daily, so repeated runs over the same window differ by a
  few records (new indexing).
* Retrieval and ranking latency: 19–45 s new vs 3–15 s old, almost all of it
  PubMed angles at NCBI's keyless rate of 3 requests/s. A free NCBI API key
  (10/s) would cut this roughly threefold.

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
  Opus's judgement, not with a person's.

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

1. **Retrieval recall on broad topics** (coral −18 points). Try larger
   per-angle limits for topics whose angles hit the limit.
2. **Embeddings unmeasured.** Needs `VOYAGE_API_KEY` locally and in Vercel.
3. **Labels unreviewed.** About 935 AI-drafted labels; a person should review
   at least the grade-2/3 ones and a sample of grade-0/1.
4. **End-to-end run not yet done** on the real database: needs migration
   0006 (and 0005).
5. **Sweep capacity.** Four accounts at a time within a 240 s budget handles
   the 10–20 student pilot; beyond ~50 accounts, fan out per account.
6. **Latency**: an NCBI API key would make PubMed searches ~3× faster.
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
* One default changes: new accounts get `digest_frequency = 'smart'`.
  Existing accounts keep their setting.
* `0006b` (separate, not automatic) moves only accounts that never chose a
  mode. On production that is the account created 2026-11-15 (pre-onboarding,
  still on the old default). Your test account chose "daily" during
  onboarding (whose default was weekly), so it is **not** moved.
* Rollback: `0006_rollback.sql`, then `0005_rollback.sql`. They drop only what
  the migrations added; the test confirms the original data is restored
  exactly. Rolling back loses cost and analytics history and screened-out
  verdicts.
* Order: apply 0005, then 0006 in the Supabase SQL editor; then (optional)
  0006b. Then deploy. The current production code works with the new schema.
