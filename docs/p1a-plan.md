# P1a plan: personalized learning pathways (approved direction, 2026-11-30)

Goal: an undergraduate who has just joined a lab creates an account and
immediately gets a structured pathway toward understanding their research
field, worth using even if nothing new is published for months. The pilot
tests whether this (cohorts B and C) is worth more than monitoring alone
(cohort A, which does not see the feature).

Decided: Sonnet 5.5 writes the pathway; one pathway per research topic;
cohort A sees nothing of it; reuse ranking, screening, study guides,
feedback and jobs; OpenAlex for historical literature.

Not in P1a: full RAG, document uploads, persistent research memory,
autonomous research agents, the assistant (P2), citation graphs as a UI, new
monitoring infrastructure.

Starts after P0 is deployed and validated.

## User experience

1. **After onboarding** (cohorts B and C, `featuresFor().readingPlan`), Home
   shows "Your learning pathway is being prepared" beside the first
   look-back. It is built in the background and never blocks onboarding.
2. **The pathway** (`/topics/[id]/pathway`, linked from Home and the topic
   page) has three stages: **Orientation**, **Foundations**, **Current
   work**. Each stage holds a few **learning units**, each built around a
   concept, a research method, or a question the student needs to
   understand (about 6–10 units in all). Each unit shows:
   * a specific learning objective ("Explain how 2,3-BPG shifts the oxygen
     dissociation curve");
   * why it matters to this student's project (one or two sentences);
   * its kind (concept, method, or question) and a difficulty
     (introductory, intermediate, advanced), relative to the student's
     stated level;
   * one to three verified papers or reviews in a recommended reading
     order, each with title, year, venue and source link, and a line on
     what to take from it;
   * "Open study guide" on each paper (the existing on-demand guide);
   * "Check my understanding" (optional, generated on demand; see 5);
   * "I understand this", "Skip, I already know this" and "I find this
     hard" (a knowledge gap);
   * difficulty and usefulness feedback (two taps: too easy, about right,
     too hard; not useful, somewhat, very).
3. **Progress**: a bar per stage and overall (units understood or
   skipped); the next suggested unit is highlighted. Skipped units collapse;
   flagged gaps stay open and are prioritised on refresh.
4. **Why these papers**: Foundations papers say why they were chosen in
   plain terms ("built on by 9 of the 14 recent papers relevant to your
   topic"), never just a citation count.
5. **Knowledge checks** (optional, on demand, never pre-generated): 3–4
   short questions on the unit's objective, grounded in the unit's papers'
   abstracts, with answers revealed after an attempt. Cached per unit, so a
   second open costs nothing.
6. **Refresh**: at most once a day, or after editing the topic (which
   marks the pathway out of date). A refresh keeps units marked understood,
   revisits units flagged hard with an easier entry paper, and uses the
   difficulty feedback.
7. **Failure states** reuse the P0 wording: the reading service being
   unavailable is said in plain words; a thin result says "Only a few
   foundational papers were found for this topic; try broadening it"; an
   empty pathway is never presented as complete.

## Technical plan

Reuse first: topic search angles, the hybrid ranker, the Haiku screen, AI
failure and spending-limit handling, `ai_usage`, events, feature flags,
study guides, `item_state`, `after()` jobs.

1. **OpenAlex adapter** (`lib/ingestion/openalex.ts`). Current terms
   (help.openalex.org, updated 2026-11-29): `mailto`/polite pool is gone;
   a free API key (`api_key` parameter) gives $1/day of usage, without a
   key $0.10/day and no paging past page 1. Search calls cost $1 per 1,000,
   list/filter calls $0.10 per 1,000, single-work lookups are free; 30
   requests/s with a key. Queries per topic, no AI:
   * angle searches (`search.title_and_abstract`, core corpus, relevance
     order, `per_page` up to 50), all years;
   * reviews: core angles filtered to `type:review`, last 5 years;
   * **co-citation**: works most referenced by the topic's relevant recent
     papers (PaperPuffin relevance ≥ 40, looked up by DOI), the main
     foundational signal.
   Retracted and withdrawn works are excluded by default. Field names
   (`referenced_works`, `abstract_inverted_index`, the `cites:` filter) are
   confirmed against the live API before the adapter is written.
2. **Ranking**: the existing hybrid score against the profile, plus capped
   signals: co-citation (up to 20%), log citations per year (up to 10%),
   review bonus for Orientation. Educational value comes from the writer's
   unit design, not from citation counts; a highly cited off-topic paper
   still fails the relevance floor.
3. **Screen**: the top ~40 go through the Haiku screen (escalation off, as
   in P0).
4. **Pathway writer**: one Sonnet 5.5 structured-output call with up to 20
   screened works (title, abstract, year, type, co-citation note), the
   student profile and level. It designs the units (objective, why it
   matters, kind, difficulty, ordered paper IDs, one line per paper). It may
   only cite IDs it was given; unknown IDs are dropped and a unit left
   without papers is removed. Every paper therefore resolves to a real
   record with a DOI, PMID or OpenAlex landing page.
5. **Knowledge checks**: a separate on-demand call (Sonnet, small) per unit,
   cached; counts against the existing per-user daily limit for on-demand
   AI.
6. **Storage** (migration 0007, additive, with rollback): `learning_paths`
   (user, topic, status, profile hash, model, cost, created),
   `learning_units` (path, stage, position, kind, objective, why, difficulty,
   state: open/understood/skipped/gap, knowledge check JSON) and
   `learning_unit_papers` (unit, publication, position, note). OpenAlex works
   are upserted into `publications` with origin `openalex`. Same
   RLS-without-policies, server-only pattern.
7. **Jobs**: built from `after()` on onboarding and on refresh, claimed once
   per topic version like the P0 first look-back, with the same budget
   checks and failure classification.
8. **Events**: `pathway_viewed`, `unit_opened`, `unit_state` (understood,
   skipped, gap), `unit_feedback` (difficulty, usefulness),
   `knowledge_check_opened`, `pathway_refreshed`. The admin pilot report
   gets a pathway section by cohort.

**Effort: 7–9 working days** (was 5–7). The learning-unit structure,
progress, skip and gap states, and on-demand knowledge checks add about two
days over an ordered paper list.

## Cost per pathway (estimate, to be measured)

Prices: Sonnet 5.5 $2/$10 per million input/output tokens, Haiku 5.5
$0.10/$0.50.

| Step | Calculation | Cost |
|---|---|---|
| OpenAlex | ~10 searches + ~5 list calls | ~$0.01 |
| Haiku screen, ~40 works | 40 × ~$0.0002 | ~$0.01 |
| Pathway writer (Sonnet 5.5) | ~12k input, ~6k output | ~$0.085 |
| **Per pathway** | | **~$0.10–0.12** |

On demand, only when the student asks: a knowledge check ≈ $0.015 per unit
(cached after); study guides as today. With a free OpenAlex key, $1/day of
OpenAlex usage covers roughly 100 pathways a day.

## Acceptance criteria

1. **Real papers only**: 100% of cited papers resolve to a retrievable
   record; an automated test rejects any ID outside the candidate set.
2. **Relevance**: on the five benchmark profiles, at least 80% of cited
   papers graded relevant (2 or 3) by you, at least one highly relevant per
   pathway, at most one graded 0.
3. **Educational quality**: for each profile, you judge at least 80% of
   units to have a clear, specific objective that matters for the project,
   and at least half of Foundations papers to be ones a student in the area
   should know (yes/no per unit and paper, on the same review page).
4. **Citation counts do not dominate**: fewer than half of Foundations
   papers overlap with the top citation-count list for the same query.
5. **Immediate value**: a pathway is ready within 2 minutes of onboarding
   for 4 of the 5 profiles, including the niche one (spectinomycin).
6. **Cost**: measured average at or below $0.15 per pathway, excluding
   on-demand guides and knowledge checks; nothing expensive is generated
   automatically per unit.
7. **Learner controls**: understood, skip, gap, progress and feedback
   persist per user and are isolated between users (tested).
8. **Failure handling**: no-credit, rate-limit, OpenAlex-unavailable and
   thin-result cases show the documented messages; unit-tested.
9. **Pilot readiness**: cohorts B and C see pathways, cohort A does not;
   events appear in the admin pilot report.

## Needed before starting

* A free OpenAlex API key (sign-up needs an email address, so you create
  it), added as `OPENALEX_API_KEY` locally and in Vercel.
