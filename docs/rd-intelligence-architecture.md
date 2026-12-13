# Repositioning for biotech and pharma R&D: architecture fit

*Updated 2026-12-13. Proposal only — nothing here is implemented. Competitive
research and customer discovery come before any roadmap commitment.*

## Principles (owner, 2026-12-13)

1. **Primary customers:** small and mid-sized biotechnology and
   pharmaceutical R&D teams.
2. **Value proposition:** signal over noise.
3. **Flagship product:** personalized **weekly** scientific-intelligence
   briefings, organized around **research programs**.
4. **Monitoring frequency and briefing delivery frequency are configured
   independently** (e.g. sources checked daily, briefing delivered weekly).
5. **Prioritization:** materiality, novelty, evidence quality, scientific
   significance, redundancy reduction, R&D implications.
6. **Critical alerts are exceptional, not routine.**
7. **Public scientific news** is a secondary, customer-acquisition channel.
8. **Academic institutional licensing** remains a potential secondary market.
9. **Confidential research-program information is a core security
   requirement**, not a later hardening step.

## Fit by principle

| Principle | What already supports it | What would change |
|---|---|---|
| 1. R&D teams | Topic profiles already carry genes, organisms, diseases, techniques, **organizations** and exclusions (`lib/types.ts`); the original example profile is a KRAS G12D / NSCLC program. ClinicalTrials.gov and FDA/EMA announcements are first-class sources (`lib/ingestion/`). | The user model is an individual student (`StudentProfile`, onboarding copy, study guides, "Explain for my research"). Needed: organizations, members and roles, programs shared by a team, per-member preferences. Touches `profiles`, `topics` ownership, `lib/auth/session.ts` and most pages. |
| 2. Signal over noise | Hybrid ranking (embeddings + lexical), the cheap Haiku screen, near-duplicate removal, relevance floor, the 62-item benchmark (`lib/ranking/`, `lib/discovery/`, `lib/ai/triage.ts`, `benchmark/`). Measured today: 38% of look-back assessments would not have been shown, so the funnel matters. | Benchmark and thresholds re-tuned on R&D profiles with domain-expert labels; "noise" for a team includes items they already know (see 5, redundancy). |
| 3. Weekly briefings by program | Weekly and smart briefing frequencies, deduplication across briefings (`lib/digests/plan.ts`, `lib/email/digest.ts`); topics map naturally to programs. | Briefing composed **per program**, with an executive summary across items, sections by kind (clinical, regulatory, competitor, biology/mechanism, methods) and "what changed since last week" for tracked trials and assets. |
| 4. Independent frequencies | Already separate in the code: monitoring runs daily (cron sweep + finalize), delivery is `digest_frequency` per account (daily, weekly, monthly, smart, important only, off). | Make both explicit settings **per program** (and per team member for delivery), e.g. a fast-moving program checked daily, a background one weekly; the UI states both. Mostly configuration and settings UI; the run planner already supports per-topic windows (`lib/monitoring/plan.ts`). |
| 5. Prioritization | The assessment already scores relevance, **novelty**, **evidence**, **strategic** importance and **significance** separately, with `whatChanged`, `whyThisMatters`, `implications`, `limitations` and signals (clinical, in-vitro only, negative result, acquired resistance, cohort size) (`lib/ai/schema.ts`). `lib/discovery/novelty.ts` keeps publication, first-available, updated and found dates apart, so an old paper found late is never presented as new. | Add an explicit **materiality** judgement (does this change a program decision: target validation, competitor position, trial outcome, safety signal, regulatory path?) and rewrite the instructions from "useful to the student" to "material to the program". **Redundancy reduction** is only partial today (near-duplicate records, cross-briefing dedupe): needed are clustering of items reporting the same development (paper + preprint + press release + trial update) into one entry, and suppression of what the team already marked known. |
| 6. Exceptional alerts | "Smart" mode emails only when something high-priority appears; alert claiming prevents duplicates (`claimAlerts`); immediate alerts are off for smart and daily users. | Define "critical" narrowly per program (e.g. competitor phase 3 readout, safety communication on the program's target or class, regulatory decision), require high materiality **and** high evidence, rate-limit per program (e.g. at most one alert a week unless overridden), and measure the alert rate as a product metric. |
| 7. Public news channel | Retrieval, screening and assessment can run without a personal profile. | A separate, non-personalized pipeline: public topic feeds, editorial review before publishing, public pages (SEO), sign-up path into a team trial; its own cost budget. Must never use or reveal customers' program definitions. |
| 8. Academic licensing | Today's product *is* the academic one (student onboarding, study guides, learning-pathway plan in docs/p1a-plan.md). | Keep it as an edition on the same core: institution-level accounts, SSO, seat licensing. The organization model in 1 serves both. |
| 9. Confidentiality | Server-only database access with row-level security on and no client policies; per-user isolation tested end to end; spending limits; logical backups with owner-only permissions; `.vercelignore` for local data. | See below: this is the largest gap. |

## Confidentiality as a core requirement

Program definitions (targets, assets, mechanisms, competitor watch lists)
are commercially sensitive. Today they are:

* sent to the AI provider in every screen and assessment, and to the
  embeddings provider;
* stored in one shared Supabase project on the Free plan (no platform
  backups), which previews also use;
* visible to anyone with the Supabase secret key or the Vercel project.

Before any R&D customer data is accepted:

1. **Provider terms:** written position on AI and embeddings data use and
   retention (zero-data-retention where available; enterprise terms),
   listed in a customer-facing data-processing description.
2. **Tenant isolation:** organization-scoped data access enforced in one
   place (and tested), separate production and preview databases, no
   shared test data.
3. **Access control and audit:** SSO for teams, least-privilege admin
   access, an audit log of who viewed or changed a program and of every
   admin access.
4. **Encryption and backups:** encrypted off-site backups with offline keys
   (docs/backup-strategy.md), paid database plan, restore drills.
5. **Data handling:** retention and deletion on request per organization;
   no program details in logs, emails to third parties, or analytics events
   (today's events carry ids and counts, not text — keep it so).
6. **Model behaviour:** safety refusals are never routed to another model
   (implemented 2026-12-13); declined records are shown as such. For
   infectious-disease or toxicology programs, refusal rates must be
   measured per program type before promising coverage.

## What is missing entirely

* **Sources R&D teams expect:** patents, conference abstracts (AACR, ASCO,
  ASH…), company press releases and investor materials, SEC filings. Press
  releases are excluded today on purpose (no reliable, searchable feed);
  these need licensed or carefully scoped sources.
* **Competitive intelligence model:** companies, assets and their trials as
  tracked entities with timelines; today organizations are only matched as
  strings (`matchedOrganizations`).
* **Billing, plans, seats** and organization administration.
* **R&D evaluation:** profiles, materiality labels from domain experts,
  and success metrics (time saved, items acted on, alert precision).

## Questions for customer discovery

* What does a team do with a material development today, and who decides
  it is material?
* Program-level or person-level briefings? Who receives the weekly email?
* Which sources are non-negotiable (patents, conferences, press releases)?
* Acceptable alert rate; what made past alerts useful or noise?
* Security expectations at first purchase (SSO, provider terms, audit, data
  residency) and who signs off.
* Price anchors: existing literature-monitoring and competitive-intelligence
  tools in use and their cost.
