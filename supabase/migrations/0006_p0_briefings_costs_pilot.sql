-- PaperPuffin P0: AI cost instrumentation, content-triggered briefings,
-- onboarding activity checks, two-stage assessment, pilot analytics and
-- feature flags.
--
-- Run once, after 0005. Additive only: no existing row is changed. The one
-- behavioural change is the DEFAULT for new accounts' briefing mode, which
-- becomes 'smart' (content-triggered); existing accounts keep their setting.
-- Moving existing accounts is a separate, reviewed step:
-- 0006b_existing_accounts_smart_briefings.sql. Rollback: 0006_rollback.sql.

-- ------------------------------------------------------------- AI usage
-- One row per AI call (or per batch result), with what it cost. Lets cost be
-- measured per stage, workflow, user, topic and finding, and lets spending
-- limits be enforced. Errors are recorded too, by kind, so "out of credit"
-- is never mistaken for "nothing relevant was published".
create table if not exists public.ai_usage (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_id uuid references public.profiles (id) on delete set null,
  topic_id uuid,
  run_id uuid,
  publication_id text,
  workflow text not null,           -- monitoring | onboarding | explain | guide | strategy | terms | assistant | benchmark
  stage text not null,              -- triage | escalation | assessment | generation
  model text not null,
  batch boolean not null default false,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_usd numeric(12, 6) not null default 0,
  status text not null,             -- ok | error
  error_kind text,                  -- no_credit | rate_limited | overloaded | auth | invalid_request | network | declined | malformed | budget_exceeded
  latency_ms integer
);
create index if not exists ai_usage_created_idx on public.ai_usage (created_at desc);
create index if not exists ai_usage_user_idx on public.ai_usage (user_id, created_at desc);
alter table public.ai_usage enable row level security;

-- ----------------------------------------------------------- pilot events
-- First-party product analytics: event name and a few properties. No IP
-- addresses, user agents or free text from the user.
create table if not exists public.events (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  name text not null,
  props jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists events_user_idx on public.events (user_id, created_at desc);
create index if not exists events_name_idx on public.events (name, created_at desc);
alter table public.events enable row level security;

-- --------------------------------------------------------------- profiles
alter table public.profiles
  -- Pilot cohort and feature flags, e.g. {"cohort": "B", "reading_plan": true}.
  add column if not exists flags jsonb not null default '{}',
  -- When the user last chose a briefing mode themselves (null: never).
  add column if not exists digest_frequency_set_at timestamptz,
  -- Last "still watching" status note, for quiet stretches.
  add column if not exists last_status_at timestamptz;

-- New accounts get content-triggered briefings. Existing rows are unchanged.
alter table public.profiles alter column digest_frequency set default 'smart';

-- ----------------------------------------------------------------- topics
-- Claimed once when a topic's first look-back is started from onboarding,
-- so retries and edits never start a second expensive check.
alter table public.topics
  add column if not exists initial_check_claimed_at timestamptz;

-- ------------------------------------------------------------ evaluations
-- The cheap relevance check's verdict. Rows screened out by it have status
-- 'screened' and no full assessment.
alter table public.evaluations
  add column if not exists triage jsonb;
