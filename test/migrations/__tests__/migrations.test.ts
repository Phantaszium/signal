import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { describe, expect, it } from "vitest";

/**
 * Applies the real migration files to a throwaway Postgres (PGlite, with
 * pgvector) seeded like production, and checks that 0005 and 0006 are
 * additive, re-runnable and reversible, and that 0006b only moves accounts
 * that never chose a briefing mode.
 */

const sql = (name: string) => readFileSync(`supabase/migrations/${name}`, "utf8");

/** What Supabase provides before any migration runs. */
const SUPABASE_STUB = `
  create schema if not exists auth;
  create schema if not exists extensions;
  create table auth.users (id uuid primary key, email text not null);
`;

const U_ONBOARDED = "00000000-0000-0000-0000-000000000001";
const U_LEGACY = "00000000-0000-0000-0000-000000000002";
const U_WEEKLY = "00000000-0000-0000-0000-000000000003";

async function seed(db: PGlite) {
  await db.exec(`
    insert into auth.users (id, email) values
      ('${U_ONBOARDED}', 'student@example.edu'),
      ('${U_LEGACY}', 'legacy@example.edu'),
      ('${U_WEEKLY}', 'weekly@example.edu');
    update public.profiles set approved = true,
      research_profile = '{"version": 2, "field": "Biochemistry"}'::jsonb where id = '${U_ONBOARDED}';
    update public.profiles set research_profile = '{"program": "Old profile"}'::jsonb where id = '${U_LEGACY}';
    update public.profiles set digest_frequency = 'weekly' where id = '${U_WEEKLY}';
    insert into public.topics (id, user_id, definition) values
      ('10000000-0000-0000-0000-000000000001', '${U_ONBOARDED}', '{"program": "Hemoglobin Oxygenation", "keywords": ["oxygen affinity"]}');
    insert into public.publications (id, origin, type, title, abstract, source, published_at)
      values ('pmid-1', 'pubmed', 'journal', 'A paper', 'Abstract', 'J', '2026-11-01');
    insert into public.monitor_runs (id, user_id, mode, status)
      values ('20000000-0000-0000-0000-000000000001', '${U_ONBOARDED}', 'scheduled', 'complete');
    insert into public.evaluations (user_id, publication_id, run_id, topic_id, prefilter_score, assessment, status, relevance, evaluated_at)
      values ('${U_ONBOARDED}', 'pmid-1', '20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 40, '{"relevance": {"score": 72}}', 'done', 72, now());
    insert into public.item_state (user_id, publication_id, saved, reading_status, notes)
      values ('${U_ONBOARDED}', 'pmid-1', true, 'reading', 'my notes');
    insert into public.digests (user_id, frequency, period_start, period_end, publication_ids)
      values ('${U_ONBOARDED}', 'daily', now() - interval '1 day', now(), '{pmid-1}');
  `);
}

/** Every existing table's rows, as JSON, restricted to the columns that existed before 0005. */
async function snapshot(db: PGlite) {
  const out: Record<string, unknown> = {};
  const columns: Record<string, string> = {
    profiles: "id, email, approved, research_profile, digest_frequency, alerts_enabled, last_digest_at",
    topics: "id, user_id, definition, sensitivity, sources, active, backfilled_at, last_checked_at",
    publications: "id, origin, type, title, abstract, source, published_at, url, doi",
    monitor_runs: "id, user_id, mode, status, diagnostics, batch_id, error",
    evaluations: "user_id, publication_id, run_id, topic_id, prefilter_score, assessment, status, relevance",
    item_state: "user_id, publication_id, saved, dismissed, reading_status, notes",
    digests: "user_id, frequency, publication_ids",
  };
  for (const [table, cols] of Object.entries(columns)) {
    out[table] = (await db.query(`select ${cols} from public.${table} order by 1, 2`)).rows;
  }
  return JSON.stringify(out);
}

const tableExists = async (db: PGlite, name: string) =>
  ((await db.query<{ n: number }>(`select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = $1`, [name])).rows[0].n === 1);

describe("migrations 0005 and 0006", { timeout: 60_000 }, () => {
  it("are additive, re-runnable and reversible, and 0006b moves only accounts that never chose", async () => {
    const db = new PGlite({ extensions: { vector } });
    await db.exec(SUPABASE_STUB);
    for (const f of ["0001_init.sql", "0002_monitoring.sql", "0003_keep_assessments_on_topic_delete.sql", "0004_paperpuffin_library.sql"]) {
      await db.exec(sql(f));
    }
    await seed(db);
    const before = await snapshot(db);

    // Forward, twice: the second run must be a no-op.
    for (let i = 0; i < 2; i++) {
      await db.exec(sql("0005_hybrid_discovery.sql"));
      await db.exec(sql("0006_p0_briefings_costs_pilot.sql"));
    }
    expect(await snapshot(db)).toBe(before);
    for (const t of ["publication_embeddings", "candidate_pool", "ai_usage", "events"]) expect(await tableExists(db, t)).toBe(true);

    // 0006 leaves the default alone, so code deployed before P0 never sees "smart".
    await db.exec(`insert into auth.users (id, email) values ('00000000-0000-0000-0000-000000000008', 'early@example.edu')`);
    // 0006c (after the deploy): new accounts default to "smart"; existing ones keep theirs.
    await db.exec(sql("0006c_default_smart_briefings.sql"));
    await db.exec(`insert into auth.users (id, email) values ('00000000-0000-0000-0000-000000000009', 'new@example.edu')`);
    const modes = (await db.query<{ email: string; digest_frequency: string }>(`select email, digest_frequency from public.profiles order by email`)).rows;
    expect(Object.fromEntries(modes.map((m) => [m.email, m.digest_frequency]))).toEqual({
      "early@example.edu": "daily",
      "legacy@example.edu": "daily",
      "new@example.edu": "smart",
      "student@example.edu": "daily",
      "weekly@example.edu": "weekly",
    });
    await db.exec(`delete from public.profiles where email = 'early@example.edu'; delete from auth.users where email = 'early@example.edu';`);

    // New columns and tables are usable.
    await db.exec(`
      insert into public.publication_embeddings (publication_id, model, embedding) values ('pmid-1', 'voyage-4-lite', '[0.1,0.2,0.3]');
      insert into public.candidate_pool (user_id, topic_id, publication_id, score, expires_at)
        values ('${U_ONBOARDED}', '10000000-0000-0000-0000-000000000001', 'pmid-1', 50, now() + interval '30 days');
      insert into public.ai_usage (workflow, stage, model, status, cost_usd) values ('monitoring', 'assessment', 'claude-opus-5-5', 'ok', 0.02);
      insert into public.events (user_id, name) values ('${U_ONBOARDED}', 'visit');
      update public.evaluations set triage = '{"decision": "relevant"}', discovery = 'monitoring' where publication_id = 'pmid-1';
    `);

    // 0006b: only the account that never chose (pre-onboarding, still the old default) moves.
    await db.exec(sql("0006b_existing_accounts_smart_briefings.sql"));
    const after = (await db.query<{ email: string; digest_frequency: string }>(`select email, digest_frequency from public.profiles where email <> 'new@example.edu' order by email`)).rows;
    expect(after.map((r) => `${r.email}:${r.digest_frequency}`)).toEqual([
      "legacy@example.edu:smart",
      "student@example.edu:daily",
      "weekly@example.edu:weekly",
    ]);

    // Roll back 0006b (as documented), then 0006 and 0005: the original data is intact.
    await db.exec(`update public.profiles set digest_frequency = 'daily' where id = '${U_LEGACY}'`);
    await db.exec(`delete from public.profiles where email = 'new@example.edu'; delete from auth.users where email = 'new@example.edu';`);
    await db.exec(sql("0006_rollback.sql"));
    await db.exec(sql("0005_rollback.sql"));
    expect(await snapshot(db)).toBe(before);
    for (const t of ["publication_embeddings", "candidate_pool", "ai_usage", "events"]) expect(await tableExists(db, t)).toBe(false);
    await db.close();
  });
});
