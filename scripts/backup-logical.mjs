// Read-only logical backup of PaperPuffin's public tables, through the
// Supabase REST API with the secret key from .env.local. See
// docs/backup-strategy.md for when to run it and how to keep the output.
//
//   node scripts/backup-logical.mjs            -> .backups/prod-<UTC timestamp>/
//
// Writes one JSON file per table plus manifest.json (row counts, SHA-256),
// with owner-only permissions (directory 700, files 600). Never prints data.
// The auth schema is not reachable over REST; export it separately (see the
// strategy document).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

if (existsSync(".env.local")) process.loadEnvFile(".env.local");
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY must be set (.env.local).");

// Every table created by supabase/migrations, in dependency order.
const TABLES = [
  "approved_emails",
  "profiles",
  "publications",
  "topics",
  "monitor_runs",
  "digests",
  "evaluations",
  "feedback",
  "item_state",
  "publication_embeddings",
  "candidate_pool",
  "ai_usage",
  "events",
];

async function fetchAll(table) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${url}/rest/v1/${table}?select=*`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Range: `${from}-${from + 999}`, "Range-Unit": "items" },
    });
    if (res.status === 404) return null; // table not created yet (migration not applied)
    if (!res.ok) throw new Error(`${table}: HTTP ${res.status}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13) + "Z";
const outDir = `.backups/prod-${stamp}`;
mkdirSync(outDir, { recursive: true, mode: 0o700 });
chmodSync(".backups", 0o700);
chmodSync(outDir, 0o700);

const manifest = { takenAt: new Date().toISOString(), source: `${new URL(url).host} public schema via REST`, tables: {} };
for (const t of TABLES) {
  const rows = await fetchAll(t);
  if (rows === null) {
    manifest.tables[t] = { missing: true };
    continue;
  }
  const body = JSON.stringify(rows);
  writeFileSync(`${outDir}/${t}.json`, body, { mode: 0o600 });
  manifest.tables[t] = { rows: rows.length, sha256: createHash("sha256").update(body).digest("hex") };
}
writeFileSync(`${outDir}/manifest.json`, JSON.stringify(manifest, null, 2), { mode: 0o600 });
console.log(outDir);
console.log(Object.fromEntries(Object.entries(manifest.tables).map(([t, v]) => [t, v.missing ? "missing" : v.rows])));
