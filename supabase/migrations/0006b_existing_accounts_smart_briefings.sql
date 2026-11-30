-- Move existing accounts that never chose a briefing mode to content-triggered
-- briefings. NOT run automatically; review first.
--
-- "Never chose" means: still on the old database default ('daily'), never
-- saved a mode in Settings (digest_frequency_set_at is null), and never went
-- through the student onboarding (research_profile has no version), whose
-- form defaulted to weekly, so anyone on 'daily' after onboarding picked it.
--
-- Preview the rows first:
--   select id, email, created_at from public.profiles
--   where digest_frequency = 'daily' and digest_frequency_set_at is null
--     and coalesce(research_profile ->> 'version', '') = '';
--
-- Undo: update public.profiles set digest_frequency = 'daily'
--   where id in (<the ids from the preview>);

update public.profiles
set digest_frequency = 'smart'
where digest_frequency = 'daily'
  and digest_frequency_set_at is null
  and coalesce(research_profile ->> 'version', '') = '';
