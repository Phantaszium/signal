-- PaperPuffin: hybrid discovery.
--
-- Run once, after 0004. Additive only: existing topics, publications,
-- assessments and saved papers are untouched, and code from before this
-- migration keeps working against it.
--
--   topics.strategy           cached AI search angles (lib/discovery/angles.ts)
--   publication_embeddings    shared embeddings, one per publication and model
--   candidate_pool            promising candidates carried to the next run
--   publications: kind, first_available_at, updated_at (development dates)
--   evaluations: discovery, profile_hash

create extension if not exists vector with schema extensions;

-- ---------------------------------------------------------------- topics
alter table public.topics
  add column if not exists strategy jsonb;

-- ---------------------------------------------------------- publications
alter table public.publications
  add column if not exists kind text,                  -- review | trial_results | dataset | ...
  add column if not exists first_available_at date,    -- PubMed entry date, trial first posted...
  add column if not exists updated_at date;            -- last meaningful update (trials)

-- ------------------------------------------------------------ embeddings
-- Shared across users: a publication is embedded once per model. No foreign
-- key, because records are embedded for ranking before (and often without)
-- being stored as candidates.
create table if not exists public.publication_embeddings (
  publication_id text not null,
  model text not null,
  embedding extensions.vector not null,
  created_at timestamptz not null default now(),
  primary key (publication_id, model)
);
alter table public.publication_embeddings enable row level security;

-- ---------------------------------------------------------- candidate pool
-- Candidates that ranked well but were over a run's assessment limit. The
-- next run ranks them again alongside its new records, so a busy week does
-- not permanently lose them. Rows expire; assessed ones are deleted.
create table if not exists public.candidate_pool (
  user_id uuid not null references public.profiles (id) on delete cascade,
  topic_id uuid not null references public.topics (id) on delete cascade,
  publication_id text not null references public.publications (id) on delete cascade,
  score smallint not null,
  angle text,
  exploratory boolean not null default false,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (user_id, topic_id, publication_id)
);
create index if not exists candidate_pool_expiry_idx on public.candidate_pool (expires_at);
alter table public.candidate_pool enable row level security;

-- ------------------------------------------------------------ evaluations
alter table public.evaluations
  add column if not exists discovery text,       -- initial | monitoring
  add column if not exists profile_hash text;    -- topic version the record was ranked against
