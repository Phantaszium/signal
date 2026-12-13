import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));

/**
 * Spending reservations against the real database (no AI calls). Writes and
 * then deletes reservation rows for one test account. Run with
 * SIGNAL_LIVE_DB_TESTS=1 SIGNAL_LIVE_BUDGET_USER=<test account id>.
 */
const userId = process.env.SIGNAL_LIVE_BUDGET_USER;

it.skipIf(!process.env.SIGNAL_LIVE_DB_TESTS || !userId)("concurrent reservations never overspend, and abandoned ones expire", { timeout: 120_000 }, async () => {
  process.loadEnvFile(".env.local");
  const { db } = await import("@/lib/supabase/admin");
  const usage = await import("@/lib/ai/usage");
  const since = new Date(Date.now() - 86_400_000);
  const spent = await usage.spentSince(since, userId);
  // Room for exactly two reservations of $0.05 under the per-user limit.
  usage.BUDGET.userDailyUsd = spent + 0.12;
  usage.BUDGET.dailyUsd = 1_000;

  const meta = { workflow: "benchmark" as const, stage: "assessment" as const, userId: userId! };
  const results = await Promise.all(Array.from({ length: 20 }, () => usage.reserveBudget(0.05, meta)));
  const granted = results.filter((r) => r.ok);
  console.log(`spent before $${spent.toFixed(4)}; 20 concurrent requests for $0.05 with $0.12 left: ${granted.length} granted`);
  expect(granted.length * 0.05).toBeLessThanOrEqual(0.12 + 1e-9);
  const { count: held } = await db().from("ai_usage").select("id", { count: "exact", head: true }).eq("user_id", userId!).eq("status", "reserved");
  expect(held).toBe(granted.length);

  for (const r of granted) if (r.ok) await r.release();
  const { count: left } = await db().from("ai_usage").select("id", { count: "exact", head: true }).eq("user_id", userId!).eq("status", "reserved");
  expect(left).toBe(0);
  expect(await usage.spentSince(since, userId)).toBeCloseTo(spent, 6);

  // One after another, the same requests get exactly the room there is.
  const sequential: Awaited<ReturnType<typeof usage.reserveBudget>>[] = [];
  for (let i = 0; i < 5; i++) sequential.push(await usage.reserveBudget(0.05, meta));
  const seqGranted = sequential.filter((r) => r.ok);
  console.log(`5 sequential requests: ${seqGranted.length} granted`);
  expect(seqGranted).toHaveLength(2);
  for (const r of seqGranted) if (r.ok) await r.release();

  // An abandoned direct reservation (process died before releasing) stops
  // counting after 15 minutes; an abandoned batch one counts until collected.
  const old = new Date(Date.now() - 20 * 60_000).toISOString();
  const { data: rows, error } = await db()
    .from("ai_usage")
    .insert([
      { user_id: userId, workflow: "benchmark", stage: "assessment", model: "reservation", status: "reserved", cost_usd: 0.7, batch: false, created_at: old },
      { user_id: userId, workflow: "benchmark", stage: "assessment", model: "reservation", status: "reserved", cost_usd: 0.3, batch: true, created_at: old },
    ])
    .select("id");
  if (error) throw error;
  try {
    const withAbandoned = await usage.spentSince(since, userId);
    console.log(`with an abandoned direct ($0.70) and batch ($0.30) reservation: counted $${(withAbandoned - spent).toFixed(2)}`);
    expect(withAbandoned - spent).toBeCloseTo(0.3, 6);
  } finally {
    await db().from("ai_usage").delete().in("id", (rows ?? []).map((r) => r.id));
  }
});
