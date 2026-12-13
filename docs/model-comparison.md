# Assessment model comparison: Opus 5.5 vs Sonnet 5.5 (2026-12-13)

Approved budget $10; spent **$5.38** (calculated from token usage at list
prices). Harness: `test/benchmark/__tests__/model-compare.test.ts`; analysis:
`node benchmark/compare-models.mjs`. Raw per-item results are in
`benchmark/model-compare/` (git-ignored) and are **not shown here**, so the
human relevance labels being collected stay independent of the AI answers.

## Method

* The production assessment request, unchanged: same prompt, schema,
  `effort: medium`, prompt caching and server-side fallback
  (`fallbacks: "default"`), one direct call per item and model. Only the
  model differs. Nothing was written to the database.
* **Review set**: the 62 items of the human relevance benchmark (5 profiles:
  hemoglobin biophysics, C. difficile microbiology, spectinomycin
  experimental evolution, hippocampal ripples, coral bleaching). Both models.
* **Refusal set**: 50 of the 81 papers assessed for the preview-test topics
  where Opus 5.5 declined most records (spectinomycin / V. natriegens and
  CRISPR–phage defence), with the test student's profile. Sonnet only; the
  Opus refusal rate on these papers is measured from the preview run's
  production usage records (same papers, same day). Running Opus on them
  again would have cost about $4 more for a number already known.
* Costs count every attempt a response used (a declined attempt plus the
  fallback that answered), each at its own model's price.

## Results

| | Opus 5.5 (production today) | Sonnet 5.5 |
|---|---|---|
| Valid structured output | 62/62 (100%) | 112/112 (100%) |
| Declined by the requested model, review set | **20/62 (32%)**, all "bio" | **0/62** |
| …by profile | spectinomycin 9/10, C. difficile 7/13, hemoglobin 4/13, neuroscience 0/13, coral 0/13 | 0 in every profile |
| Declined, refusal set (microbiology, CRISPR/phage) | 23/25 spectinomycin, 21/28 CRISPR onboarding, 15/26 CRISPR batch (preview run) | **0/50** |
| Served by the fallback model (`claude-opus-5`) | 32% of review set; every decline was rescued | not needed |
| Cost per assessment, direct | mean **$0.052** (no fallback $0.041; with fallback $0.075) | mean **$0.019** |
| Latency per assessment | p50 17.5 s, p90 33 s; with fallback p50 31 s | p50 11.9 s, p90 13.7 s |
| Output tokens (answering model) | 1,819 | 1,643 |

Of Opus's fallback cost, $0.22 in total came from the declined attempts
themselves (about $0.011 each). Whether a declined attempt is billed depends
on the refusal category; this report counts it, so Opus costs err high by at
most that amount.

### Relevance judgements (review set, both models, same 62 items)

| | Opus 5.5 | Sonnet 5.5 |
|---|---|---|
| Mean relevance score | 44.5 | 41.0 |
| Shown (score ≥ 40) | 36 | 32 |
| Scored ≥ 60 | 24 | 17 |
| Agreement with the benchmark's AI labels (Opus 5.5 labeller): binary κ, rank correlation | 0.81, 0.93 | 0.57, 0.92 |

* The two models rank the papers almost identically (rank correlation
  **0.97**, mean absolute score difference 5 points, no item more than 25
  points apart, same significance level for 87%).
* Sonnet is more conservative in the middle of the scale: of the 15 items
  in different score bands, 13 were scored one band lower by Sonnet (8 from
  "relevant" to "adjacent", 4 from "adjacent" to hidden, 1 from "highly
  relevant" to "relevant") and 2 one band higher.
* The higher agreement of Opus with the existing AI labels is expected and
  is **not evidence of better quality**: those labels were written by Opus
  5.5. Your labels are the ground truth; once exported,
  `node benchmark/compare-models.mjs <labelsDir>` scores both models against
  them and counts relevant papers each model would have hidden.
* Where Opus fell back, its answers came from `claude-opus-5`, and differed
  from Sonnet's twice as much (mean 8.2 points vs 4.0): a third of
  "Opus" assessments in life-science topics are written by a different,
  older model.

### Scientific accuracy and reasoning (manual spot check)

I read the abstracts behind the largest disagreements between Sonnet and the
benchmark labels and compared each stated reason with the abstract. Sonnet's
reasons were factually accurate: no invented findings, organisms or methods,
and each named the specific mismatch between the record and the profile
(examples withheld until your labels are in). The disagreements are
calibration: Sonnet tends to call a broad review of the student's mechanism
"adjacent" (which the code caps at 59) where the labeller called it highly
relevant. Opus scores the same reviews similarly to Sonnet (mean 44 vs 43),
so this is a labeller difference, not a model difference. A prompt note
("a review squarely on the student's mechanism is direct relevance; novelty
is scored separately") would address it for either model.

## Cost per assessment, monitoring run and new account

Calculated from the measured per-assessment costs above (batch = half price;
batch requests have no fallback, so declined batch items are retried
directly at full price, as the finalize job does).

| | Opus 5.5 | Sonnet 5.5 |
|---|---|---|
| One explanation ("Explain for my research") | $0.04–0.08 | $0.02 |
| Nightly monitoring run, 25 assessments, topic outside life sciences | ≈ $0.51 | ≈ $0.24 |
| Nightly run, microbiology-type topic (~90% declined in batch) | ≈ $1.75 | ≈ $0.24 |
| New account: 90-day look-back (27 direct assessments) + screen, terms, strategy | **$1.15 (non-bio) to $2.00 (microbiology)** | **≈ $0.55** |

With Opus, a new microbiology account can exceed the $2 per-user daily limit
on its first day; with Sonnet it uses about a quarter of it.

## Risks specific to Sonnet 5.5

1. **Its server-side fallback does not retry "bio" declines** (it retries
   only "cyber" and "frontier_llm"). Sonnet declined nothing in 112 life-science
   calls, but if it does decline, the record would be marked "declined"
   instead of being rescued. Before switching, add a one-step client retry:
   a Sonnet decline is re-sent once to Opus 5.5 with its fallback. Small
   change in `lib/ai/evaluate.ts`; it keeps today's behaviour as the safety
   net.
2. Slightly more conservative relevance scores: wait for your labels to see
   whether that hides papers you consider relevant, or removes noise.
3. Guides, explanations, terms and strategies all use `SIGNAL_MODEL`; they
   would switch too. The live pipeline test should be re-run on Sonnet
   (about $0.10) before deploying.

## Cheaper 90-day look-back (investigation)

Measured on the three preview topics (80 full assessments):

* 30 of 80 (38%) scored below 40 and were never shown.
* The Haiku screen predicts this well: "relevant" averaged 60–66,
  "uncertain" 39–49, "not relevant" 14–25 — yet 7 "not relevant" records
  were still fully assessed, as fillers.
* Output tokens dominate the cost (1,600–2,200 per assessment); prompt
  caching already works (≈ 4k cached tokens per call).

Options, largest saving first:

| Change | Per new account | Notes |
|---|---|---|
| Today (Opus 5.5) | $1.15–2.00 | 27 direct assessments, waits ~2.5 min |
| Sonnet 5.5 | ≈ $0.55 | Measured; no refusals; faster |
| + assess only screen-relevant records plus the best "uncertain" up to **10** now; put the rest in the next nightly batch | ≈ $0.35 | Needs a small change to the look-back plan; first results arrive sooner (10 calls instead of 27). The niche spectinomycin topic had 1 "relevant" and 21 "uncertain", so the "uncertain" fill matters there. |
| + never fully assess screen "not relevant" records | small extra saving | Removes filler assessments that scored 14–25 |
| `effort: low` for look-back assessments | unmeasured | Fewer thinking tokens; would need a quality check on the benchmark (≈ $1) |

The deferral can partly be done with configuration today: setting
`SIGNAL_BACKFILL_CANDIDATES` lower leaves more of the look-back to the
nightly batch.

## Production readiness

**Ready on the branch (tested, not deployed):** migrations 0005/0006
applied to production; end-to-end preview test passed (previous report);
fixes since: per-attempt cost accounting, fallback model pricing, spending
limits on every AI feature, topic 404, short topic names, deploy ignore
file. Regression suite: 183 passed, 7 skipped (live/benchmark), typecheck and
lint clean; topic 404 verified on the new preview.

**Blocking or strongly advised before deploying to production:**

1. **Model decision.** Today's default (Opus 5.5) declines a third of
   ordinary life-science papers, costs 2.6× Sonnet per assessment and up to
   3.6× per new microbiology account, and serves those papers from an older
   model. Recommendation: switch `SIGNAL_MODEL` to `claude-sonnet-5-5`, with
   the Opus retry described above, after your labels confirm Sonnet does not
   hide relevant papers. This is a production configuration change and
   needs your approval.
2. **Spending limits** now cover every AI feature, but the overall limit is
   $10/day: at today's Opus costs, 5–8 new accounts in one day would pause
   AI work for everyone. Review `SIGNAL_DAILY_AI_BUDGET_USD` for the pilot
   size.
3. **Database backups.** The production Supabase project is on the free plan
   with no automatic backups; the only backups are the local logical ones.

**After deploy:** apply 0006c (approved sequence); 0006b stays unapplied.
