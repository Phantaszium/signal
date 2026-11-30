# P1a plan: personalized reading plans (draft for approval)

Goal: a new student gets something worth reading on day one, whatever the
publication rate of their field. PaperPuffin finds the papers that define
their topic, orders them into a short plan that fits their level and project,
and teaches each one through the existing study guides. The pilot then tests
whether this (cohort B) is worth more to students than monitoring alone
(cohort A).

Not in P1a: the assistant (P2), full-text access, citation graphs as a UI,
new monitoring infrastructure.

## User experience

1. **After onboarding** (cohort B and C only, `featuresFor().readingPlan`),
   Home shows "Your reading plan is being prepared" next to the first
   look-back. It is built in the background and never blocks onboarding.
2. **The plan** (new page `/topics/[id]/plan`, linked from Home and the
   topic page). One plan per topic, in three short stages:
   * **Orientation** (1–2 items): a recent review or overview that maps
     the field.
   * **Foundations** (3–5 items): the papers the field builds on, oldest
     concept first.
   * **Current work** (2–3 items): recent papers, preferring ones
     PaperPuffin already assessed as relevant for this student.

   Each item shows the title, year, venue, the source link, an estimated
   difficulty (introductory, intermediate or advanced, relative to the
   student's stated level), and two lines written for this student: why
   it is in the plan and what to look for in it. Items labelled
   "foundational" say why (for example, "cited by 9 of the 14 recent papers
   relevant to your topic"), never just a citation count.
3. **Reading** an item opens the existing paper page with its study guide
   (`generateGuide`, at the student's level). The plan tracks progress with
   the existing `reading_status` (to read, reading, read).
4. **Feedback** after an item is marked read, in two taps: difficulty (too
   easy, about right, too hard) and usefulness (not useful, somewhat,
   very). Stored as events and used for the next plan.
5. **Refresh**: the student can ask for a new plan (at most once a day),
   and editing the topic marks the plan out of date. A refreshed plan keeps
   items already read and adjusts difficulty from the feedback.
6. **Failure states** reuse the P0 copy: "PaperPuffin's paper-reading
   service was unavailable", "No foundational papers found for this topic
   yet; try broadening it", never an empty plan presented as complete.

## Technical plan

Reuse first: the topic's search angles, the hybrid ranker, the Haiku screen,
the AI failure and spending-limit handling, `ai_usage`, events, feature
flags, study guides, `item_state`.

1. **OpenAlex adapter** (`lib/ingestion/openalex.ts`), verified against the
   live API before use. Polite pool (`mailto`, generic client name), free
   API key if cursor paging is needed. Three queries per topic, no AI:
   * angle searches (title and abstract) over all years, 25 works per
     angle, sorted by relevance;
   * reviews: the core angles filtered to `type:review`, last 5 years;
   * **co-citation**: the works most often referenced by the topic's
     relevant recent papers (those PaperPuffin assessed at relevance ≥ 40,
     looked up by DOI or PMID). This is the main foundational signal: it
     says "your field's current papers build on this", which a raw
     citation count does not.
2. **Ranking**: the existing hybrid score against the profile, plus capped
   signals: co-citation count (up to 20% of the score), log citations per
   year (up to 10%), review bonus for Orientation. Citation counts never
   decide alone; a highly cited off-topic paper still fails the relevance
   floor.
3. **Screen**: the top ~40 go through the existing Haiku screen (Sonnet on
   uncertainty), so only on-topic works reach the plan writer.
4. **Plan writer**: one structured-output call (`zodOutputFormat`) with up
   to 15 screened works (title, abstract, year, type, co-citation note),
   the student profile and level. It may only choose from the IDs it is
   given; the response is validated and unknown IDs are dropped. Every
   item therefore resolves to a real OpenAlex record with a DOI, PMID or
   landing page. Model: Sonnet 5.5 by default; benchmark against Opus on
   the five profiles and keep the cheaper one if quality holds.
5. **Storage** (migration 0007, additive): `reading_plans` (user, topic,
   status, profile hash, created, model, cost) and `reading_plan_items`
   (plan, publication, stage, position, why, look_for, difficulty).
   OpenAlex works are upserted into `publications` with origin `openalex`.
   Same RLS-without-policies, server-only pattern as today.
6. **Jobs**: built from `after()` on onboarding and on refresh, claimed once
   per topic version like the P0 initial check, with the same budget
   checks and failure classification.
7. **Feedback** events: `plan_viewed`, `plan_item_opened`,
   `plan_item_read`, `plan_item_feedback` (difficulty, usefulness),
   `plan_refreshed`. The admin pilot report gets a reading-plan section
   (plans built, items read, feedback distribution, by cohort).

Estimated effort: 5–7 working days including tests and the benchmark below.

## Cost per plan (estimate, to be measured)

| Step | Calculation | Cost |
|---|---|---|
| OpenAlex retrieval | free tier | $0 |
| Haiku screen, ~40 works | 40 × ~$0.0002 | ~$0.01 |
| Sonnet escalations, ~25% | 10 × ~$0.004 | ~$0.04 |
| Plan writer (Sonnet 5.5) | ~8k input, ~3k output | ~$0.05 |
| **Per plan** | | **~$0.10** (Opus writer: ~$0.15) |

Study guides are generated on demand, as today, and recorded separately in
`ai_usage`; a student who opens guides for every item in an 8-item plan adds
roughly 8 guide calls. Plan cost is recorded per plan, so the admin report
shows the measured figure after the first week.

## Acceptance criteria

1. **Real papers only**: 100% of plan items resolve to a retrievable
   record (DOI, PMID or OpenAlex landing page); validated by an automated
   test that rejects any ID not in the candidate set.
2. **Relevance**: on the five benchmark profiles, at least 80% of plan
   items graded relevant (2 or 3) by you, and at least one item per plan
   graded highly relevant. At most one item per plan graded 0.
3. **Foundational quality**: for each profile, you judge at least half of
   the Foundations items to be papers a student in that area should know
   (a yes/no per item in the same review page).
4. **Citation counts do not dominate**: no plan item that fails the
   relevance screen, and Foundations items are not simply the most cited
   works (checked: fewer than half overlap with the top citation-count
   list for the same query).
5. **Immediate value**: a plan is ready within 2 minutes of onboarding for
   4 of the 5 profiles, including the niche one (spectinomycin), where
   monitoring finds almost nothing.
6. **Cost**: measured average at or below $0.15 per plan.
7. **Failure handling**: no-credit, rate-limit and empty-result cases show
   the documented messages; covered by unit tests.
8. **Pilot readiness**: cohort B and C accounts see plans, cohort A does
   not; plan and feedback events appear in the admin pilot report.

## Decisions needed

1. Plan writer: Sonnet 5.5 (cheaper) unless the benchmark shows Opus is
   clearly better. Agree?
2. One plan per topic, or one combined plan across a student's topics?
   Recommended: per topic.
3. Should cohort A see a teaser of the plan feature, or nothing (cleaner
   comparison)? Recommended: nothing.
