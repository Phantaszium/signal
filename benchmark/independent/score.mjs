// Builds provisional reference labels from the independent evaluators and
// scores Opus 5.5 and Sonnet 5.5 (benchmark/model-compare/results.json)
// against them.
//   node benchmark/independent/score.mjs [outDir]
// Reference rules: an item has a consensus label only when both evaluators
// (first pass) gave the same grade; otherwise it is flagged as a
// disagreement and never forced. Refused or missing evaluations leave the
// item without a reference. Sensitivity analyses re-score with each
// evaluator alone, and with disagreements resolved low and high.
// AI consensus is a provisional reference, not expert ground truth.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadItems } from "./prompt.mjs";

const here = new URL(".", import.meta.url).pathname;
const outDir = process.argv[2] ?? join(here, "out");
const { items } = loadItems();
const ids = items.map((i) => i.id);
const profileOf = Object.fromEntries(items.map((i) => [i.id, i.profile]));

// ---- evaluator runs ----
const runs = readdirSync(outDir)
  .filter((f) => f.endsWith(".json") && !f.includes("-smoke") && f !== "report.json")
  .map((f) => JSON.parse(readFileSync(join(outDir, f), "utf8")));
const providers = [...new Set(runs.map((r) => r.provider))].sort();
if (providers.length < 2) throw new Error(`need runs from two evaluator families, found: ${providers.join(", ") || "none"}`);
const runOf = (p, pass) => runs.find((r) => r.provider === p && r.pass === pass);
const byId = (run) => Object.fromEntries((run?.results ?? []).map((r) => [r.id, r]));
const ev = Object.fromEntries(providers.map((p) => [p, { model: runOf(p, 1).model, p1: byId(runOf(p, 1)), p2: runOf(p, 2) ? byId(runOf(p, 2)) : null }]));
const [A, B] = providers;
const g = (p, id, pass = "p1") => (ev[p][pass]?.[id]?.status === "ok" ? ev[p][pass][id].grade : null);

// ---- candidate models (already-collected Opus/Sonnet assessments) ----
const band = (s) => (s >= 80 ? 3 : s >= 60 ? 2 : s >= 40 ? 1 : 0); // same bands as compare-models.mjs
const compare = JSON.parse(readFileSync(join(here, "../model-compare/results.json"), "utf8")).filter((r) => r.set === "review");
const candidates = [...new Set(compare.map((r) => r.requested))].sort();
// status: ok (own answer), declined (the requested model refused; under the
// production policy there is no fallback), missing (error or invalid output).
const cand = Object.fromEntries(
  candidates.map((m) => [
    m,
    Object.fromEntries(
      compare
        .filter((r) => r.requested === m)
        .map((r) => {
          const declined = r.fellBack || r.stopReason === "refusal";
          return [r.caseId, { status: declined ? "declined" : r.ok ? "ok" : "missing", grade: !declined && r.ok ? band(r.score) : null, usd: r.usd, latencyMs: r.latencyMs, servedBy: r.servedBy }];
        }),
    ),
  ]),
);

// ---- metrics ----
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const q = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};
function weightedKappa(pairs, k = 4) {
  // quadratic weights
  const n = pairs.length;
  if (n < 2) return NaN;
  const O = Array.from({ length: k }, () => new Array(k).fill(0));
  for (const [a, b] of pairs) O[a][b]++;
  const ra = O.map((row) => row.reduce((s, x) => s + x, 0));
  const cb = O[0].map((_, j) => O.reduce((s, row) => s + row[j], 0));
  let num = 0, den = 0;
  for (let i = 0; i < k; i++)
    for (let j = 0; j < k; j++) {
      const w = ((i - j) / (k - 1)) ** 2;
      num += w * O[i][j];
      den += (w * ra[i] * cb[j]) / n;
    }
  return den === 0 ? 1 : 1 - num / den;
}
function binary(pairs, t) {
  // pairs: [reference, predicted]
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const [r, p] of pairs) {
    const R = r >= t, P = p >= t;
    if (R && P) tp++; else if (!R && P) fp++; else if (R && !P) fn++; else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : NaN;
  const recall = tp + fn ? tp / (tp + fn) : NaN;
  return { tp, fp, fn, tn, precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : NaN, fpr: fp + tn ? fp / (fp + tn) : NaN, fnr: tp + fn ? fn / (tp + fn) : NaN };
}
function scoreSet(ref, model, set, { declinedAsZero = false } = {}) {
  const pairs = [];
  const excluded = { declined: 0, missing: 0 };
  for (const id of set) {
    const c = cand[model][id];
    if (c?.status === "ok") pairs.push([ref[id], c.grade]);
    else if (c?.status === "declined" && declinedAsZero) pairs.push([ref[id], 0]);
    else excluded[c?.status ?? "missing"]++;
  }
  return {
    n: pairs.length,
    excluded,
    exact: pairs.filter(([a, b]) => a === b).length / pairs.length,
    withinOne: pairs.filter(([a, b]) => Math.abs(a - b) <= 1).length / pairs.length,
    weightedKappa: weightedKappa(pairs),
    at2: binary(pairs, 2),
    at3: binary(pairs, 3),
  };
}
// Paired bootstrap of (Sonnet - Opus) on F1@2 and weighted kappa, items where both answered.
function bootstrapDiff(ref, set, m1, m2, reps = 2000) {
  const both = set.filter((id) => cand[m1][id]?.status === "ok" && cand[m2][id]?.status === "ok");
  let s = 12345;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
  const f1 = [], wk = [];
  for (let r = 0; r < reps; r++) {
    const sample = both.map(() => both[Math.floor(rnd() * both.length)]);
    const p = (m) => sample.map((id) => [ref[id], cand[m][id].grade]);
    f1.push(binary(p(m1), 2).f1 - binary(p(m2), 2).f1);
    wk.push(weightedKappa(p(m1)) - weightedKappa(p(m2)));
  }
  const ci = (xs) => { const v = xs.filter(Number.isFinite); return [q(v, 0.025), q(v, 0.975)]; };
  return { n: both.length, f1Diff: ci(f1), weightedKappaDiff: ci(wk) };
}

// ---- reference labels ----
const status = {};
const refs = { consensus: {}, evaluatorA: {}, evaluatorB: {}, resolvedLow: {}, resolvedHigh: {} };
for (const id of ids) {
  const a = g(A, id), b = g(B, id);
  if (a != null) refs.evaluatorA[id] = a;
  if (b != null) refs.evaluatorB[id] = b;
  if (a == null || b == null) { status[id] = "no-reference"; continue; }
  refs.resolvedLow[id] = Math.min(a, b);
  refs.resolvedHigh[id] = Math.max(a, b);
  if (a === b) { refs.consensus[id] = a; status[id] = "consensus"; } else status[id] = Math.abs(a - b) === 1 ? "disagree-by-1" : "disagree-by-2+";
}
const stableConsensus = Object.keys(refs.consensus).filter((id) => [A, B].every((p) => !ev[p].p2 || g(p, id, "p2") === refs.consensus[id]));

const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : "n/a");
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : "n/a");
const report = { evaluators: Object.fromEntries(providers.map((p) => [p, ev[p].model])), candidates, generated: new Date().toISOString() };

console.log("NOTE: the reference is AI consensus, not expert human ground truth.\n");
console.log("== Evaluators: reliability, cost, latency ==");
report.evaluatorRuns = runs.map((r) => {
  const rs = r.results;
  const c = (s) => rs.filter((x) => x.status === s).length;
  const lat = rs.filter((x) => x.status === "ok").map((x) => x.latencyMs);
  const row = { provider: r.provider, model: r.model, pass: r.pass, n: rs.length, ok: c("ok"), refused: c("refused"), missing: c("missing"), usd: r.totalUsd, medianLatencyMs: q(lat, 0.5), p90LatencyMs: q(lat, 0.9) };
  console.log(`${r.provider} ${r.model} pass ${r.pass}: ok ${row.ok}/${row.n}, refused ${row.refused}, missing ${row.missing}; $${r.totalUsd.toFixed(3)}; latency median ${(row.medianLatencyMs / 1000).toFixed(1)}s p90 ${(row.p90LatencyMs / 1000).toFixed(1)}s`);
  for (const x of rs.filter((x) => x.status !== "ok")) console.log(`   ${x.status}: ${x.id} (${x.detail})`);
  return row;
});

console.log("\n== Evaluator agreement and uncertainty ==");
const pairsAB = ids.filter((id) => g(A, id) != null && g(B, id) != null).map((id) => [g(A, id), g(B, id)]);
report.agreement = {
  n: pairsAB.length,
  exact: pairsAB.filter(([a, b]) => a === b).length / pairsAB.length,
  withinOne: pairsAB.filter(([a, b]) => Math.abs(a - b) <= 1).length / pairsAB.length,
  weightedKappa: weightedKappa(pairsAB),
  binaryAgreeAt2: pairsAB.filter(([a, b]) => (a >= 2) === (b >= 2)).length / pairsAB.length,
  binaryAgreeAt3: pairsAB.filter(([a, b]) => (a >= 3) === (b >= 3)).length / pairsAB.length,
  statusCounts: Object.fromEntries(["consensus", "disagree-by-1", "disagree-by-2+", "no-reference"].map((s) => [s, ids.filter((id) => status[id] === s).length])),
  stableConsensus: stableConsensus.length,
};
const ag = report.agreement;
console.log(`${A} vs ${B}: n=${ag.n}, exact ${pct(ag.exact)}, within one ${pct(ag.withinOne)}, weighted kappa ${f2(ag.weightedKappa)}, same side of >=2 ${pct(ag.binaryAgreeAt2)}, of >=3 ${pct(ag.binaryAgreeAt3)}`);
console.log(`items: ${JSON.stringify(ag.statusCounts)}; consensus stable across both passes: ${ag.stableConsensus}`);
console.log(`confusion (rows ${A} 0..3, columns ${B} 0..3)`);
for (let i = 0; i <= 3; i++) console.log(`  ${i}: ${[0, 1, 2, 3].map((j) => String(pairsAB.filter(([a, b]) => a === i && b === j).length).padStart(3)).join(" ")}`);
for (const p of providers) {
  const confs = ids.map((id) => ev[p].p1[id]).filter((x) => x?.status === "ok");
  const byConf = ["low", "medium", "high"].map((c) => {
    const s = confs.filter((x) => x.confidence === c).map((x) => x.id).filter((id) => g(A, id) != null && g(B, id) != null);
    return `${c} ${confs.filter((x) => x.confidence === c).length} (agree ${s.length ? pct(s.filter((id) => g(A, id) === g(B, id)).length / s.length) : "n/a"})`;
  });
  let retest = "";
  if (ev[p].p2) {
    const rp = ids.filter((id) => g(p, id) != null && g(p, id, "p2") != null).map((id) => [g(p, id), g(p, id, "p2")]);
    retest = `; test-retest exact ${pct(rp.filter(([a, b]) => a === b).length / rp.length)}, weighted kappa ${f2(weightedKappa(rp))} (n=${rp.length})`;
  }
  console.log(`${p} confidence: ${byConf.join(", ")}${retest}`);
}

console.log("\n== Candidate models: refusals, missing, cost, latency (review set, existing runs) ==");
report.candidateReliability = {};
for (const m of candidates) {
  const rs = Object.values(cand[m]);
  const c = (s) => rs.filter((x) => x.status === s).length;
  const own = rs.filter((x) => x.status === "ok");
  const row = { n: rs.length, ok: c("ok"), declined: c("declined"), missing: c("missing"), usdPerAssessment: mean(rs.map((x) => x.usd)), medianLatencyMs: q(own.map((x) => x.latencyMs), 0.5), p90LatencyMs: q(own.map((x) => x.latencyMs), 0.9) };
  report.candidateReliability[m] = row;
  console.log(`${m}: own answers ${row.ok}/${row.n}, declined ${row.declined} (production policy: not retried, no fallback), missing ${row.missing}; $${row.usdPerAssessment.toFixed(4)}/assessment as run; latency median ${(row.medianLatencyMs / 1000).toFixed(1)}s p90 ${(row.p90LatencyMs / 1000).toFixed(1)}s`);
}

function printScore(label, s) {
  console.log(`  ${label.padEnd(18)} n=${String(s.n).padStart(2)} (excl. declined ${s.excluded.declined}, missing ${s.excluded.missing})  exact ${pct(s.exact)}  w-kappa ${f2(s.weightedKappa)}  ` +
    `>=2: P ${pct(s.at2.precision)} R ${pct(s.at2.recall)} F1 ${f2(s.at2.f1)} FPR ${pct(s.at2.fpr)} FNR ${pct(s.at2.fnr)}  ` +
    `>=3: P ${pct(s.at3.precision)} R ${pct(s.at3.recall)} F1 ${f2(s.at3.f1)} FPR ${pct(s.at3.fpr)} FNR ${pct(s.at3.fnr)}`);
}

console.log("\n== Primary: against consensus labels (agreed items only) ==");
const consensusIds = Object.keys(refs.consensus);
report.primary = {};
for (const m of candidates) {
  report.primary[m] = { ownAnswers: scoreSet(refs.consensus, m, consensusIds), productionPolicy: scoreSet(refs.consensus, m, consensusIds, { declinedAsZero: true }) };
  printScore(m, report.primary[m].ownAnswers);
  if (report.primary[m].ownAnswers.excluded.declined) printScore(`  (declined = not shown)`, report.primary[m].productionPolicy);
}
if (candidates.length === 2) {
  const [m1, m2] = candidates.includes("claude-sonnet-5-5") ? ["claude-sonnet-5-5", candidates.find((c) => c !== "claude-sonnet-5-5")] : candidates;
  report.bootstrap = bootstrapDiff(refs.consensus, consensusIds, m1, m2);
  const b = report.bootstrap;
  console.log(`  ${m1} minus ${m2}, paired bootstrap 95% CI (n=${b.n} both answered): F1@2 [${f2(b.f1Diff[0])}, ${f2(b.f1Diff[1])}], weighted kappa [${f2(b.weightedKappaDiff[0])}, ${f2(b.weightedKappaDiff[1])}]`);
}

console.log("\n== Missed highly relevant papers (consensus 3, model below 2 or no answer) ==");
report.missedHighlyRelevant = {};
for (const m of candidates) {
  const missed = consensusIds.filter((id) => refs.consensus[id] === 3 && !(cand[m][id]?.status === "ok" && cand[m][id].grade >= 2));
  report.missedHighlyRelevant[m] = missed.map((id) => ({ id, model: cand[m][id]?.status === "ok" ? cand[m][id].grade : cand[m][id]?.status ?? "missing" }));
  console.log(`  ${m}: ${missed.length} of ${consensusIds.filter((id) => refs.consensus[id] === 3).length}${missed.length ? " — " + report.missedHighlyRelevant[m].map((x) => `${x.id} (${x.model})`).join(", ") : ""}`);
}

console.log("\n== By research profile (consensus items) ==");
report.byProfile = {};
for (const p of [...new Set(items.map((i) => i.profile))].sort()) {
  const set = consensusIds.filter((id) => profileOf[id] === p);
  const disagreements = ids.filter((id) => profileOf[id] === p && status[id].startsWith("disagree")).length;
  console.log(` ${p}: ${set.length} consensus, ${disagreements} disagreements`);
  report.byProfile[p] = { consensus: set.length, disagreements };
  for (const m of candidates) {
    const s = scoreSet(refs.consensus, m, set);
    report.byProfile[p][m] = s;
    console.log(`   ${m.padEnd(18)} n=${s.n} exact ${pct(s.exact)} w-kappa ${f2(s.weightedKappa)} >=2 P ${pct(s.at2.precision)} R ${pct(s.at2.recall)} F1 ${f2(s.at2.f1)}${s.excluded.declined ? ` (declined ${s.excluded.declined})` : ""}`);
  }
}

console.log("\n== Sensitivity to evaluator disagreement ==");
report.sensitivity = {};
const scenarios = [
  ["consensus only", refs.consensus],
  ["stable consensus", Object.fromEntries(stableConsensus.map((id) => [id, refs.consensus[id]]))],
  [`${A} alone`, refs.evaluatorA],
  [`${B} alone`, refs.evaluatorB],
  ["disagree -> lower", refs.resolvedLow],
  ["disagree -> higher", refs.resolvedHigh],
];
for (const [label, ref] of scenarios) {
  report.sensitivity[label] = {};
  console.log(` ${label}:`);
  for (const m of candidates) {
    const s = scoreSet(ref, m, Object.keys(ref));
    report.sensitivity[label][m] = s;
    printScore(m, s);
  }
}

console.log("\n== Items flagged for future expert review (evaluators disagree by 2+, or either low confidence) ==");
const flagged = ids.filter((id) => status[id] === "disagree-by-2+" || status[id] === "no-reference" || [A, B].some((p) => ev[p].p1[id]?.confidence === "low"));
report.flaggedForExpertReview = flagged.map((id) => ({ id, profile: profileOf[id], status: status[id], [A]: g(A, id), [B]: g(B, id) }));
console.log(`  ${flagged.length}: ${flagged.join(", ") || "none"}`);

report.referenceLabels = Object.fromEntries(ids.map((id) => [id, { status: status[id], consensus: refs.consensus[id] ?? null, [A]: g(A, id), [B]: g(B, id) }]));
writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 1));
console.log(`\n-> ${join(outDir, "report.json")}`);
