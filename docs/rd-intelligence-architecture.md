# Repositioning for biotech and pharma R&D: architecture fit (2026-12-13)

Proposed positioning: **"Signal over noise"**. The flagship is a personalized
weekly scientific-intelligence briefing for R&D teams that ranks material
developments by scientific significance, novelty, evidence quality and
implications for the team's programs. Public scientific news is a secondary
product and an acquisition channel.

This note records which parts of today's architecture support that, which
need changes, and what is missing. **Nothing here is implemented.**

## What already fits

| Component | Where | Why it fits |
|---|---|---|
| Program-style topic profiles | `lib/types.ts` (`TopicProfile`), `lib/data/profile.ts` | Genes, organisms, diseases, techniques, **organizations** and exclusions were designed around R&D programs; the original example profile is KRAS G12D / NSCLC with Mirati/BMS. |
| R&D-relevant sources | `lib/ingestion/` | PubMed, Europe PMC, bioRxiv/medRxiv, **ClinicalTrials.gov** (registrations, status changes, posted results), **FDA and EMA announcements**, Zenodo. Trials and regulatory items are already first-class records, not papers. |
| Search angles per topic | `lib/discovery/angles.ts`, `strategy.ts` | AI-written search angles with a term-derived fallback; suited to program definitions. |
| Hybrid ranking and pre-screen | `lib/ranking/`, `lib/discovery/rank.ts`, `embeddings.ts`, `lib/ai/triage.ts` | Lexical + embedding (pgvector) ranking, a cheap Haiku screen before the full assessment. This is the "noise" filter. |
| Multi-dimensional assessment | `lib/ai/schema.ts` | Already scores **relevance, novelty, evidence, strategic** importance and **significance** (major/moderate/minor) separately, with `whatChanged`, `whyThisMatters`, `implications`, `nextSteps`, `limitations`, and signals (clinical, in-vitro only, negative result, acquired resistance, cohort size). This is most of a materiality model. |
| New vs existing literature | `lib/discovery/novelty.ts` | Keeps publication, first-available, updated and evaluated dates apart, so a trial status change or posted result counts as new and an old paper found late does not. |
| Weekly and "smart" briefings | `lib/digests/plan.ts`, `lib/email/digest.ts`, `lib/monitoring/run.ts` | Daily, weekly and smart (send only when something high-priority appears) frequencies; deduplication across briefings. |
| Cost control and accounting | `lib/ai/usage.ts`, `ai_usage` | Per-call usage and cost, daily global and per-user limits (now covering every AI feature), batch processing at half price. |
| Feedback and learning signals | `feedback`, `item_state`, `lib/preferences/model.ts` | Relevance feedback and saved/dismissed state per user. |
| Pilot instrumentation | `events`, `lib/flags.ts`, admin pilot report | Cohorts, feature flags, event tracking: reusable to test R&D value propositions. |
| Operations | crons, admin pages, test restriction | Scheduled sweep/finalize, admin cost and screening reports, preview isolation. |

## What needs modification

1. **The user model is a student, not a team.** `StudentProfile`
   (academic level, research question, explanation level), onboarding copy,
   "Explain for my research", study guides and the assessment prompt all
   address an individual learner. Needed: an organization/team entity,
   shared programs (topics) with several members, roles, and per-member
   preferences. This touches `profiles`, `topics` (ownership), RLS-free
   server access patterns, `lib/auth/session.ts` and most pages.
2. **Prompt framing.** `lib/ai/prompt.ts` and the assessment instructions
   judge usefulness "for the student's project". For R&D the question is
   materiality to a program: does this change a target's validation, a
   competitor's position, a trial's likely outcome, a safety signal, a
   regulatory path? The schema mostly exists; the instructions, the
   `strategic` dimension's definition and the priority rules need rewriting,
   and the benchmark needs R&D profiles and R&D reviewers.
3. **Briefing composition.** Today's briefing lists items. A team briefing
   needs sections (by program, by kind: clinical, regulatory, competitor,
   mechanism/biology), an executive summary across items, and "what changed
   since last week" for tracked trials and competitors.
4. **Competitive intelligence.** Organizations are matched
   (`matchedOrganizations`) but there is no entity model: no company/asset
   registry, no tracking of a competitor's trials and announcements as a
   timeline. Needed for "implications for R&D programs".
5. **Confidentiality.** Program definitions are commercially sensitive and
   are sent to the AI provider and stored in a shared Supabase project.
   Needed: a data-processing position (provider retention terms, zero data
   retention where available), per-organization isolation, audit logging,
   SSO, and a production database plan with backups (today's free plan has
   none).
6. **Model refusals.** The model benchmark (docs/model-comparison.md)
   shows Opus 5.5 declining most microbiology, phage and even hemoglobin
   records in the "bio" category. Pharma programs in infectious disease,
   toxicology or gene therapy will hit this more often. The model choice,
   fallback handling and, if needed, Anthropic's Life Sciences Verification
   Program are prerequisites, not details.
7. **Spending limits per organization**, not per user, with plan-based
   allowances.

## What is missing

* **Sources R&D teams expect**: patents, conference abstracts (AACR, ASCO,
  ASH...), company press releases and investor materials, SEC filings. Today
  press releases are excluded on purpose (no reliable, searchable feed);
  these need licensed or carefully scoped sources.
* **Billing and plans** (none today), organization admin, seat management.
* **Public news product**: a non-personalized pipeline that writes public
  summaries of significant developments, public pages (SEO), and an editorial
  review step. It can reuse retrieval, screening and assessment, but needs a
  public content model, a publishing workflow and its own cost budget.
* **Evaluation for the new audience**: an R&D benchmark (profiles,
  materiality labels from domain experts) replacing the student benchmark.

## Suggested order, if pursued

1. Validate demand with 3–5 R&D users on the current system, configured by
   hand (programs as topics, weekly briefing), before rebuilding the user
   model. The pilot instrumentation already supports this.
2. Resolve the model/refusal question and the data-confidentiality position.
3. Organizations and shared programs; rewrite prompts for materiality;
   R&D benchmark.
4. Briefing composition and competitor timelines.
5. Public news as a separate, later pipeline.
