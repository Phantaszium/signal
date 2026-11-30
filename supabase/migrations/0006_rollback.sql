-- Roll back 0006. Drops only what 0006 added. Data in ai_usage and events is
-- lost (cost and analytics history); nothing else is touched. Accounts moved
-- to 'smart' briefings must be moved back first (see 0006b), because the
-- application before 0006 does not know that value.

alter table public.evaluations drop column if exists triage;
-- Screened-out rows have no assessment; earlier code only reads done/pending rows.
delete from public.evaluations where status = 'screened';
alter table public.topics drop column if exists initial_check_claimed_at;
alter table public.profiles alter column digest_frequency set default 'daily';
alter table public.profiles
  drop column if exists last_status_at,
  drop column if exists digest_frequency_set_at,
  drop column if exists flags;
drop table if exists public.events;
drop table if exists public.ai_usage;
