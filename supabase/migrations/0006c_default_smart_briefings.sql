-- New accounts get content-triggered ("smart") briefings by default.
-- Apply only AFTER the P0 code is deployed: earlier code has no "smart"
-- mode, and its Briefings page fails for an account that has it.
-- Existing rows are unchanged (a column default only affects new rows).
--
-- Undo: alter table public.profiles alter column digest_frequency set default 'daily';

alter table public.profiles alter column digest_frequency set default 'smart';
