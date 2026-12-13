# Database backup strategy (2026-12-13)

## Where we are

* Production database: Supabase project `kfckfrxhinaetbpgefnm`, **Free
  plan**. Supabase states the Free plan has **no automatic backups** and
  pauses projects after one week of inactivity (500 MB database limit).
  (supabase.com/pricing and /docs/guides/platform/backups, read 2026-12-13.)
* The only backups are logical JSON exports on the owner's Mac
  (`.backups/`, git-ignored, owner-only permissions, FileVault on, not in
  Time Machine or iCloud). Size today: about 5 MB, 13 tables.
* The database holds account emails, research descriptions and topics
  (confidential to each user), AI assessments and usage records. If
  PaperPuffin moves to R&D teams, research-program information becomes
  commercially sensitive, and backups must be treated with the same care
  as the live database.

## Recommendation: upgrade to Supabase Pro ($25/month) now; not PITR yet

| Option | What it adds | Verdict |
|---|---|---|
| Stay on Free | nothing; projects pause after a week of inactivity | **Not adequate** once real users depend on the data: one bad migration or accidental delete is recoverable only from a manual export |
| **Pro, from $25/month** | **daily backups kept 7 days**, restorable from the dashboard; no pausing; 8 GB disk; $10 compute credit | **Recommended now.** Cheap insurance; removes the pausing risk that already caused one outage |
| Point-in-time recovery add-on, $100/month per 7 days | restore to any moment (worst-case loss about 2 minutes); replaces daily backups | Not yet: the data changes mostly in two daily jobs, so a day's loss is small and re-creatable. Revisit with paying R&D customers |
| Team, from $599/month | 14 days of backups, SSO, compliance features | Only with enterprise customers |

Physical daily backups do not include passwords of custom database roles
(we use none) or Storage objects (we store none).

## The strategy

1. **Platform backups (after upgrading):** Supabase daily backups, 7 days.
   They cover the whole database including `auth`, and are the first
   choice for a full restore.
2. **Before every migration, production deploy or bulk data change:** a
   logical backup on the owner's machine, as done for 0005/0006:
   * `node scripts/backup-logical.mjs` (all public tables, manifest with row
     counts and SHA-256; owner-only permissions);
   * the auth users table, which REST cannot read:
     `npx supabase db query --remote=<ref> --read-only "select id, email,
     created_at, last_sign_in_at, raw_app_meta_data from auth.users"
     > .backups/<dir>/auth_users.json` — only the columns needed to re-link
     accounts; never export password hashes or tokens unless a full
     restore of sign-ins is the goal.
   Check the manifest against live counts before going ahead.
3. **Weekly off-site copy (encrypted):** a full `pg_dump` (schemas
   `public` and `auth`), encrypted before it leaves the machine, stored
   somewhere other than the laptop:
   * `npx supabase db dump --remote=<ref> -p "$DB_PASSWORD" -s public,auth
     -f dump.sql` (needs the database password and Docker, or a local
     `pg_dump` 17 against the session-pooler connection string);
   * encrypt with `age -r <public key> dump.sql > dump.sql.age`; keep the age
     private key offline (password manager or hardware key), never next to
     the backups;
   * store in a private bucket in a separate cloud account, or an
     encrypted external drive; keep 4 weekly and 3 monthly copies;
   * delete the unencrypted `dump.sql` immediately.
   This is the copy that survives losing both the laptop and the Supabase
   project. It can later move to a scheduled GitHub Action with the
   connection string and age public key as repository secrets.
4. **Local hygiene:** keep at most the last two pre-change logical backups
   in `.backups/`; delete older ones (today the 2026-11-30 backup is
   superseded). Never copy backups into the repository, chat tools, email
   or shared drives. `.gitignore` and `.vercelignore` both exclude
   `.backups/`.
5. **Restore drills, quarterly:** restore the latest logical backup into
   a scratch database (the PGlite restore check used for 0005/0006, or a
   throwaway Supabase project) and compare row counts and hashes with the
   manifest. A backup that has never been restored is not yet a backup.

## How to restore

* **Whole database, recent:** Supabase dashboard → Database → Backups →
  restore a daily backup (Pro). The project is unavailable during the
  restore; everything written after the backup is lost.
* **A table or rows:** load the table's JSON from a logical backup into a
  scratch schema and copy back the needed rows with SQL; never overwrite a
  whole live table without a fresh backup first.
* **Everything, if the project is lost:** create a project, apply
  `supabase/migrations` in order, restore the encrypted weekly dump
  (`age -d`, then `psql`), point the Vercel environment variables at the new
  project, and re-run the smoke tests in docs/deploy-checklist.md.

## Owner actions

1. Upgrade the project to Pro (billing change; owner only).
2. Create an age key pair; keep the private key offline.
3. Store the database password in the password manager (Supabase →
   Settings → Database), needed for the weekly dump.
4. Decide on the off-site location for the encrypted weekly copies.
