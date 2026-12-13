# Discovery pipeline

How PaperPuffin finds, ranks and assesses developments for a research topic,
why it changed in November 2026, and what it costs.

Guiding principle: **maximise recall during retrieval, keep promising
candidates during ranking, maximise precision during AI assessment, and say
plainly how strong the evidence is.**

---

## 1. What was wrong with the previous pipeline

Read from the code as it stood at `aa5b6cc`.

| Stage | Code | Weakness |
|---|---|---|
| Retrieval | `lib/ingestion/pubmed.ts` `buildQuery`, `europepmc.ts` `buildPreprintQuery`, `clinicaltrials.ts` `buildTrialQuery` | Every keyword, synonym, gene, organism and disease was ORed into **one** query. A single broad term ("hemoglobin") matched thousands of records. PubMed returns the newest 120–200, so the read was effectively "the last few days of everything mentioning hemoglobin". For the hemoglobin benchmark profile, 6,149 records matched over 90 days and the 400 that were read contained **no** relevant record. |
| Prefilter | `lib/ranking/scoring.ts` `prefilterScore` | Fixed points per matched term (keyword 15, organism 12, disease 9, gene 7). It rewarded records that mention many profile words and could not see a record that addresses the question in different words. It never looked at the description the student wrote. |
| Allocation | `lib/monitoring/plan.ts` `allocateCandidates` | Fair across topics, but within a topic it was pure score order. Twenty sickle cell clinical papers could take every slot from the one structural paper. Candidates over the limit were dropped for good once they left the date window. |
| Assessment | `lib/ai/prompt.ts`, `schema.ts` | One relevance number. Nothing distinguished direct, mechanistic, methodological or translational relevance from keyword overlap, and nothing enforced consistency between the reasoning and the score. |
| Sources | `lib/ingestion/*` | Journal articles, preprints and trials only, all labelled by a 4-value `type`. Reviews, errata, conference abstracts, trial registrations and trial results were not told apart. |
| Dates | `publications.published_at` only | A paper from three months ago found in a topic's first look-back was presented as a new development. |
| Diagnostics | `lib/monitoring/diagnosis.ts` | Could say "25 assessed, none relevant" when 120 more ranked candidates were never assessed. |

## 2. The new architecture

```
topic saved ──► AI writes 5–10 search angles (cached on topics.strategy, keyed by profile hash)
                    │
daily / manual run  ▼
  per topic:  one Boolean search per angle per source ──► merge, dedupe by id + DOI
              (PubMed, Europe PMC preprints, ClinicalTrials.gov, Zenodo)
  shared:     bioRxiv / medRxiv feeds, FDA + EMA announcements
              → kept if they satisfy an angle locally, or are among the 40 closest by vocabulary
  + candidates carried forward from earlier runs (candidate_pool)
                    │
                    ▼
  hybrid ranking: embeddings (Voyage) + angle coverage + lexical + centrality + entities + methods
                  (TF-IDF similarity instead of embeddings if the service is unavailable)
                    │
                    ▼
  skip already assessed → near-duplicate removal → angle-diverse order → 1 slot in 7 exploratory
  → round-robin across topics up to the budget → leftovers (score ≥ 35) carried 30 days
                    │
                    ▼
  AI assessment (batch, unchanged budget): relevance kind + facets, evidence, novelty,
  "genuinely new", write-up. Superficial ≤ 39, adjacent ≤ 59, enforced in code.
                    │
                    ▼
  developments → new / updated → briefings and digests
               → earlier work  → "Worth knowing from the past few months" on Home
```

### Retrieval: search angles (`lib/discovery/angles.ts`, `strategy.ts`)

* An angle is an AND of concept groups; each group ORs genuine synonyms.
  `(hemoglobin OR haemoglobin) AND (allostery OR cooperativity OR T-to-R transition)`.
* The AI writes them from the whole topic (name, description, terms, and
  the student's project). The prompt forbids searching a broad concept
  alone and requires exactly one **exploratory** angle (searched with a
  smaller limit, its results must earn their place in ranking).
* Cached on the topic and rebuilt only when the topic's searched fields
  change (`profileHash`). Daily cost: zero.
* If the AI fails, `deriveStrategy` builds angles from the terms: each
  keyword phrase alone, entities and techniques only combined with keywords.
  Never broader than the old single query.
* Query syntax per source: `pubmedQuery`, `europePmcQuery`, `trialsQuery`,
  `zenodoQuery`. Unit-tested.
* Rate limits: PubMed angles run sequentially with a 350 ms gap (110 ms
  with `NCBI_API_KEY`), then one esummary/efetch for the merged ids in
  chunks of 200. Europe PMC 3 concurrent, ClinicalTrials.gov 4, Zenodo 2.
  An angle that fails is recorded; the rest still count.

### Ranking (`lib/ranking/hybrid.ts`, `lib/discovery/rank.ts`, `embeddings.ts`)

| Component | Weight (embeddings / lexical fallback) |
|---|---|
| Similarity to the topic description | 0.30 / 0.30 (TF-IDF) |
| Similarity to the best-matching angle | 0.15 / – |
| Angle coverage (1 → 0.6, 2 → 0.85, 3+ → 1) | 0.20 / 0.25 |
| Keyword phrases, each counted once, title hits double | 0.10 / 0.15 |
| Centrality (a matched concept is in the title) | 0.10 / 0.15 |
| Tracked genes, organisms, diseases | 0.075 / 0.075 |
| Techniques | 0.075 / 0.075 |

Raw term frequency is never counted, so repeating a keyword 40 times
moves the score by at most a point (tested). A record that satisfied a
targeted angle always goes on to ranking; only exploratory or
semantic-only records need a minimum score (30 / 38 / 48 by sensitivity).

**Embedding provider.** Chosen: **Voyage `voyage-3.5-lite`** at 512 dimensions.

| Option | Recurring cost | Quality on scientific text | Complexity / latency |
|---|---|---|---|
| Voyage voyage-3.5-lite | $0.02 / M tokens, first 200M free | Strong general retrieval incl. scientific | One HTTP call per 128 records, ~1 s; needs a key |
| OpenAI text-embedding-3-small | $0.02 / M | Comparable | Same, another vendor |
| Supabase built-in gte-small (Edge Function) | Free | Weaker on biomedical text, 384-d | Needs an Edge Function deployed and maintained |
| Local model in the Vercel function (transformers.js) | Free | Depends on the model | 100 MB+ cold starts, 10–25 s CPU per 500 abstracts |
| Self-hosted SPECTER2 / MedCPT | Server cost | Best for biomedical papers | GPU host to run and monitor |

Prices are as of 2026 and should be checked before relying on them. The
interface is one module, so the provider can change. Publication
embeddings are global (`publication_embeddings`, one per record and model),
and topic embeddings are cached on the strategy until the profile changes.
Without `VOYAGE_API_KEY`, or on any error, ranking falls back to lexical
similarity and the run records `ranking: "lexical"`.

### Allocation (`lib/monitoring/plan.ts`)

* Near-duplicates (title word overlap ≥ 0.7, e.g. a preprint and its
  published version with different DOIs) are dropped in favour of the
  better-ranked one and counted.
* Each further pick from an already-represented angle is discounted
  (`score / (1 + 0.35 × picks so far)`), so angles share the budget.
* One slot in seven goes to the best exploratory candidate when there is one.
* Leftovers scoring ≥ 35 (top 40 per topic) go to `candidate_pool` and are
  ranked again next run, for 30 days from when they were first seen.
* Records already assessed for this user are never re-assessed, except in
  a new topic's first look-back for records judged before the topic existed
  (unchanged behaviour). Assessments now store the `profile_hash` they were
  ranked against, for future selective re-assessment.
* Budgets unchanged: 25 per scheduled run, 12 per manual check, +15 for a
  topic's first look-back.

### Development types (`lib/discovery/kinds.ts`) and sources

| Category | Kinds | Source |
|---|---|---|
| Papers and preprints | research article, preprint, review, systematic review / meta-analysis, methods, conference abstract, commentary, correction, retraction | PubMed (from publication types), Europe PMC, bioRxiv, medRxiv |
| Clinical trials | new trial, trial update, trial results posted | ClinicalTrials.gov (first-posted / results / last-update dates) |
| Regulatory | regulatory announcement | FDA press releases, EMA news (official RSS) |
| Datasets and tools | dataset, software | Zenodo |

Each source is one module returning `Publication`s; searched sources go
through `runAngles`, and shared feeds through `fetchSharedFeeds`. New sources
are opt-in per topic. New topics get Zenodo, plus trials and regulatory
news when the topic looks clinical (`looksClinical`). Existing topics keep
their sources.

**Not added: company press releases.** There is no official, reliable,
topic-searchable feed of them. Scientifically meaningful industry news
reaches PaperPuffin as a regulatory decision, a trial registration, status
change or results, or a paper. A generic news feed would break the rule
that every item is an authoritative primary record.

### Assessment (`lib/ai/prompt.ts`, `schema.ts`, `evaluate.ts`)

New fields: `relevanceKind` (direct, mechanistic, methodological,
translational, adjacent, superficial, unrelated), `facets` (question,
mechanism, methods, usefulness), and `newFinding`. The prompt separates
relevance from evidence quality, explains that a company or agency
announcement can be highly relevant with weak evidence, and treats
preprints, registry results and computational predictions as unvalidated.
`parseEvaluation` caps relevance at 39 for superficial or unrelated
records and at 59 for adjacent ones, so the threshold cannot be cleared by
keyword overlap. Thresholds are unchanged (40 / 50 / 65 by sensitivity).
Token usage is recorded on every assessment.

### Dates and windows (`lib/discovery/novelty.ts`)

* Kept separately: `published_at`, `first_available_at` (PubMed entry
  date, preprint posting date, trial first posted), `updated_at` (trial
  last update), and evaluation time.
* **Initial discovery:** a topic's first check looks back 90 days (was 30),
  with +15 assessments. Its candidates are stored with `discovery = 'initial'`.
* **Ongoing monitoring:** from a day before the last successful check (2–14 days).
* **Missed developments:** a topic is only marked checked when every source
  answered and every candidate was assessed, so failures re-read their
  window; over-limit candidates come back through the pool.
* A development is **new** if it became available, or was meaningfully
  updated, within 21 days before PaperPuffin found it. Older ones are
  **earlier work**: kept out of briefings, digests and alerts, and shown on
  Home under "Worth knowing from the past few months".
* Not built: a "foundational literature" search for older landmark papers.
  Students already list their foundational papers in their profile.

### Diagnostics (`lib/monitoring/types.ts`, `diagnosis.ts`)

Each topic check now records: strategy origin (AI or derived), ranking
mode, per angle × source counts (matching, read, failed), duplicates
removed, records below the ranking floor, carried in and out, best score
left unassessed, assessments rejected by kind of relevance, and the AI cost.
The user-facing explanation:

* never says a topic is judged while well-ranked candidates are still
  waiting ("…carried to the next check, so this topic is not fully judged yet");
* says what was rejected ("8 shared terms but not substance, 4 only background");
* suggests narrowing the terms only when most rejections were superficial
  or unrelated, not when they were near misses;
* still separates failed sources, failed assessments, nothing new, and an
  unusually narrow topic.

### Preserved

Shared `publications` table, per-user `evaluations`, scheduled Message
Batches and the finalize step, manual checks with direct calls and
fallbacks, round-robin fairness across topics, sensitivity thresholds, the
digest and alert machinery, study guides, the library, and the existing
lexical prefilter (still used by the benchmark baseline). All schema
changes are additive. Code tolerates a database where 0005 has not run.

---

## 3. Costs

### Assumptions

* Assessment on Claude Opus 5.5 at medium effort: about 2,500 input tokens
  (instructions ~1,800, topics ~400, record ~500) and about 1,800 output
  tokens (JSON ~900 plus reasoning). That is ≈ **$0.046 direct, $0.023 in a
  batch**. *Estimate*: every assessment now stores its real token usage
  (`assessment.usage`, `TopicCheck.costUsd`), so replace this after the
  first week of runs.
* An active user has 2 topics, gets a daily scheduled check, and runs 4
  manual checks a month.
* Assessed per user per day: the new pipeline assesses only new, passing
  candidates. In the benchmark, the hemoglobin topic retrieved ~1 new
  record a day and the broader C. difficile topic ~5. Assume **5 a day**
  (range 2–25; 25 is the cap and was routinely hit by broad topics before).
* Search strategy: ~$0.03 per topic save. Embeddings: < $0.05 per user per
  month, less as records are shared.
* Infrastructure at scale: Supabase Pro and Vercel Pro (~$45 / month),
  growing with database size and function time.

### Per active user per month

| Item | Assumed volume | Cost |
|---|---|---|
| Scheduled assessments (batch) | 150 | $3.45 |
| Manual checks (direct) | 4 × 12 | $2.21 |
| First look-backs | 40 per new topic, once | ~$0.92 one-off |
| Strategies, embeddings | – | < $0.10 |
| **Total** | | **≈ $5.70** (range ≈ $3–$20) |

### At scale

| Active users | AI | Infrastructure | Total / month |
|---|---|---|---|
| 100 | ≈ $570 | ≈ $45 | **≈ $600** |
| 1,000 | ≈ $5,700 | ≈ $100–150 | **≈ $5,800** |
| 10,000 | ≈ $57,000 | ≈ $500–1,000 | **≈ $58,000** |

AI assessment is ~95% of the cost at every scale. Before 10,000 users:

1. **Two-stage assessment** (largest lever, not yet built): a short
   relevance judgement first (kind, facets, score; ~150 output tokens), and
   the full write-up only for records that pass (~20%). Estimated 3–5×
   cheaper. Needs a benchmark run to confirm the short judgement agrees
   with the full one.
2. **Model choice** for assessment (`SIGNAL_MODEL`). Claude Sonnet 5.5 is
   half the price per token. Measure on the benchmark before switching.
3. **The scheduled sweep** reads every account in one 300 s function.
   That holds to a few hundred users. Beyond that, fan out per account
   (Vercel Queues or per-account cron invocations).

---

## 4. Benchmark (`test/benchmark/`)

`SIGNAL_BENCHMARK=1 npx vitest run test/benchmark/__tests__/benchmark.test.ts`
(needs `ANTHROPIC_API_KEY` with credit; `SIGNAL_BENCHMARK_ONLY=id,id` to
limit). It compares the old pipeline (single OR query + lexical prefilter)
with the new one (angles + hybrid ranking + allocation) on **identical
sources** (PubMed, Europe PMC preprints, ClinicalTrials.gov) and an
**identical window** (2026-08-31 to 2026-11-28, a first look-back). The
assessment budget is K = 40. Expanded sources are measured separately.

**Ground truth.** Graded labels (0–3) on a pooled set: each pipeline's top
60 and its top 40, a deterministic sample of 30 of the rest of what it
retrieved, and an independent reference (the top 60 from PubMed's own
best-match ranking of the broad query, which neither pipeline controls).
Labels are drafted by Claude against the full profile and stored in
`benchmark/labels/<profile>.json`. **They have not been reviewed by a
person yet.** Edit grades there and re-run; cached labels are reused.
Recall is pooled recall, relative to every relevant record found by any of
the three.

Profiles (`test/benchmark/profiles.ts`): hemoglobin oxygenation
(biophysics), C. difficile colonisation resistance (microbiology),
spectinomycin resistance in V. natriegens (niche, experimental evolution),
hippocampal sharp-wave ripples (neuroscience), and coral bleaching (marine
ecology, broad).

### Results so far (2026-11-29)

Only **hemoglobin** has a complete run. The Anthropic account ran out of
credit part-way through labelling the others. Their numbers are
meaningless and are not reported; re-run once credit is added. Ranking ran
in **lexical fallback** mode (no Voyage key yet), so these numbers do not
include embeddings.

| Hemoglobin, K = 40 | Old | New |
|---|---|---|
| Records retrieved (of matching) | 400 (of 6,149) | 104 (of 158) |
| Pooled retrieval recall (25 relevant) | 0.00 | 0.88 |
| Candidate recall (relevant in top 40) | 0.00 | 0.72 |
| Precision of the top 40 | 0.00 | 0.47 |
| Highly relevant (grade 3) in top 40 | 0 | 2 |
| nDCG@40 | 0.13 | 0.64 |
| Angles covered by relevant top-40 records | 0 | 6 of 8 |
| Est. AI cost per relevant candidate | n/a (none) | $0.05 |
| Retrieval + ranking latency | 8.9 s | 11.7 s |
| PubMed best-match reference: relevant found | 0 of 4 | 1 of 4 |

What this shows:

* The old pipeline found **nothing** relevant: the newest 400 of 6,149
  "hemoglobin OR …" records were clinical anaemia, transfusion and iron
  papers. This is the empty-feed problem students saw.
* The new pipeline's top 40 included the mitapivat phase 3 paper (RISE UP)
  and its registry entry (pyruvate kinase activation lowering 2,3-BPG), an
  agent-based model of oxygen–hemoglobin binding, 2,3-DPG depletion in
  stored blood, a novel unstable variant, glycated-hemoglobin allostery,
  and a pigeon hemoglobin crystal structure.
* **Recall gap.** Three relevant records the new pipeline missed were all
  in the PubMed best-match reference: a general review of allostery (no
  hemoglobin in the abstract), HbF regulation in sickle cell disease, and
  base editing for β-hemoglobinopathies. The last two are translational
  work at the edge of the profile; the labeller rated them 2 of 3.
  Widening the exploratory angle would catch them at the cost of more
  noise. Left as is until the other profiles are measured.
* **Expanded sources:** 27 FDA/EMA announcements and no Zenodo records were
  in the window. None matched this topic, which is correct; none of them
  concerned hemoglobin.
* One benchmark profile is not enough to tune weights. The ranking weights
  and cosine calibration in `hybrid.ts` are starting values; tune them on
  all five profiles with embeddings on.

---

## 5. Rollout checklist

1. Run `supabase/migrations/0005_hybrid_discovery.sql` in the Supabase SQL
   editor (additive; safe with the current production code).
2. Add Anthropic API credit. The account was out of credit on 2026-11-29,
   which also stops production assessments.
3. Optional: add `VOYAGE_API_KEY` in Vercel (Production and Preview) for
   semantic ranking, with a payment method on the Voyage account.
4. Deploy. Existing topics get AI angles on their next check (or when
   edited). Their first new-style run is a normal window, not a 90-day one,
   because they are already backfilled.
5. Re-run the benchmark for all five profiles, with embeddings, and review
   the labels.
