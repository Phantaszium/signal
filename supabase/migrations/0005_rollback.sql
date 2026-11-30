-- Roll back 0005. Drops only what 0005 added: cached search strategies,
-- shared embeddings, the candidate pool, development dates and kinds, and the
-- discovery label on assessments. Publications, assessments, topics and saved
-- papers are kept. Run 0006_rollback.sql first if 0006 was applied.

alter table public.evaluations
  drop column if exists profile_hash,
  drop column if exists discovery;
drop table if exists public.candidate_pool;
drop table if exists public.publication_embeddings;
alter table public.publications
  drop column if exists updated_at,
  drop column if exists first_available_at,
  drop column if exists kind;
alter table public.topics drop column if exists strategy;
-- The vector extension is left installed; it is harmless and may be used elsewhere.
