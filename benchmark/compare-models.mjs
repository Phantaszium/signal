// Aggregate comparison of assessment models from benchmark/model-compare/results.json
// (written by test/benchmark/__tests__/model-compare.test.ts).
//   node benchmark/compare-models.mjs [labelsDir]
// Prints aggregates only, never per-item grades, so it can be shared while the
// human labels are still being collected. With labelsDir (the exported human
// labels, as for review/agreement.mjs) it also scores each model against them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const results = JSON.parse(readFileSync(join(here, "model-compare/results.json"), "utf8"));
const key = existsSync(join(here, "review/key.json")) ? JSON.parse(readFileSync(join(here, "review/key.json"), "utf8")) : {};
const labelsDir = process.argv[2];
const human = {};
if (labelsDir) {
  for (const f of readdirSync(labelsDir).filter((f) => f.endsWith(".json"))) {
    const doc = JSON.parse(readFileSync(join(labelsDir, f), "utf8"));
    const d = doc.data ?? doc;
    if (typeof d.grade === "number" && !d.expert) human[f.slice(0, -5)] = d.grade;
  }
}

const models = [...new Set(results.map((r) => r.requested))].sort();
const q = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}% (${n}/${d})` : "n/a");
const $ = (x) => `$${x.toFixed(4)}`;
// Score bands used for comparison with 0-3 grades. 40 is the display floor.
const band = (s) => (s >= 80 ? 3 : s >= 60 ? 2 : s >= 40 ? 1 : 0);

function rankCorr(pairs) {
  const rank = (xs) => {
    const idx = xs.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(xs.length);
    for (let i = 0; i < idx.length; ) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return r;
  };
  const a = rank(pairs.map((p) => p[0]));
  const b = rank(pairs.map((p) => p[1]));
  const ma = mean(a), mb = mean(b);
  const cov = a.reduce((s, x, i) => s + (x - ma) * (b[i] - mb), 0);
  const va = a.reduce((s, x) => s + (x - ma) ** 2, 0);
  const vb = b.reduce((s, x) => s + (x - mb) ** 2, 0);
  return cov / Math.sqrt(va * vb);
}

function kappa(pairs) {
  const n = pairs.length;
  if (!n) return NaN;
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pa = pairs.filter(([a]) => a).length / n;
  const pb = pairs.filter(([, b]) => b).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}

console.log("== Reliability, refusals, cost and latency ==");
for (const m of models) {
  for (const set of ["review", "preview"]) {
    const rs = results.filter((r) => r.requested === m && r.set === set);
    if (!rs.length) continue;
    const fell = rs.filter((r) => r.fellBack);
    const cats = {};
    for (const r of fell) cats[r.refusalCategory] = (cats[r.refusalCategory] ?? 0) + 1;
    const hardRefusal = rs.filter((r) => r.stopReason === "refusal");
    const errors = rs.filter((r) => r.failure?.startsWith("error"));
    const malformed = rs.filter((r) => !r.ok && r.failure?.startsWith("malformed"));
    const fbCost = fell.reduce((s, r) => s + r.attempts.filter((a) => a.kind === "message").reduce((x, a) => x + a.usd, 0), 0);
    console.log(`\n${m} — ${set} set, n=${rs.length}`);
    console.log(`  valid structured output   ${pct(rs.filter((r) => r.ok).length, rs.length)}   malformed ${malformed.length}   API errors ${errors.length}`);
    console.log(`  declined by requested model ${pct(fell.length + hardRefusal.length, rs.length)}   categories ${JSON.stringify(cats)}`);
    console.log(`  served by fallback        ${pct(fell.length, rs.length)}   unrecovered refusals ${hardRefusal.length}`);
    console.log(`  cost per assessment       mean ${$(mean(rs.map((r) => r.usd)))}  median ${$(q(rs.map((r) => r.usd), 0.5))}  (declined attempts add ${$(fbCost)} in total)`);
    console.log(`  cost when no fallback     mean ${$(mean(rs.filter((r) => !r.fellBack).map((r) => r.usd)))}   with fallback mean ${$(mean(fell.map((r) => r.usd)))}`);
    console.log(`  latency                   p50 ${(q(rs.map((r) => r.latencyMs), 0.5) / 1000).toFixed(1)}s  p90 ${(q(rs.map((r) => r.latencyMs), 0.9) / 1000).toFixed(1)}s  with fallback p50 ${(q(fell.map((r) => r.latencyMs), 0.5) / 1000).toFixed(1)}s`);
    console.log(`  output tokens (answering model) mean ${mean(rs.map((r) => r.attempts.at(-1)?.output ?? 0)).toFixed(0)}`);
  }
}

console.log("\n== Relevance judgements on the 62-item review set ==");
const byModel = Object.fromEntries(models.map((m) => [m, new Map(results.filter((r) => r.requested === m && r.set === "review" && r.ok).map((r) => [r.caseId, r]))]));
for (const m of models) {
  const rs = [...byModel[m].values()];
  const withKey = rs.filter((r) => key[r.caseId]);
  const pairs = withKey.map((r) => [band(r.score), key[r.caseId].aiGrade]);
  console.log(`\n${m}: n=${rs.length}   mean score ${mean(rs.map((r) => r.score)).toFixed(1)}   shown (>=40) ${pct(rs.filter((r) => r.score >= 40).length, rs.length)}   >=60 ${pct(rs.filter((r) => r.score >= 60).length, rs.length)}`);
  console.log(`  vs the benchmark's AI labels (Opus 5.5 labeller, not ground truth): exact band ${pct(pairs.filter(([a, b]) => a === b).length, pairs.length)}  within one ${pct(pairs.filter(([a, b]) => Math.abs(a - b) <= 1).length, pairs.length)}  binary(>=2) kappa ${kappa(pairs.map(([a, b]) => [a >= 2, b >= 2])).toFixed(2)}  rank corr ${rankCorr(withKey.map((r) => [r.score, key[r.caseId].aiGrade])).toFixed(2)}`);
  const kinds = {};
  for (const r of rs) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  console.log(`  relevance kinds ${JSON.stringify(kinds)}`);
  if (Object.keys(human).length) {
    const hp = rs.filter((r) => human[r.caseId] !== undefined);
    const hpairs = hp.map((r) => [band(r.score), human[r.caseId]]);
    console.log(`  vs HUMAN labels: n=${hp.length}  exact band ${pct(hpairs.filter(([a, b]) => a === b).length, hp.length)}  within one ${pct(hpairs.filter(([a, b]) => Math.abs(a - b) <= 1).length, hp.length)}  binary(>=2) kappa ${kappa(hpairs.map(([a, b]) => [a >= 2, b >= 2])).toFixed(2)}  rank corr ${rankCorr(hp.map((r) => [r.score, human[r.caseId]])).toFixed(2)}`);
    const missed = hp.filter((r) => human[r.caseId] >= 2 && r.score < 40).length;
    console.log(`  human-relevant (>=2) hidden by this model (<40): ${missed}`);
  }
}

if (models.length === 2) {
  const [a, b] = models;
  const both = [...byModel[a].keys()].filter((id) => byModel[b].has(id));
  const pairs = both.map((id) => [byModel[a].get(id).score, byModel[b].get(id).score]);
  const diffs = pairs.map(([x, y]) => Math.abs(x - y));
  const shownAgree = pairs.filter(([x, y]) => x >= 40 === y >= 40).length;
  console.log(`\n${a} vs ${b} on the same ${both.length} items: rank corr ${rankCorr(pairs).toFixed(2)}  mean |score diff| ${mean(diffs).toFixed(1)}  median ${q(diffs, 0.5)}  same shown/hidden decision ${pct(shownAgree, both.length)}  same band ${pct(pairs.filter(([x, y]) => band(x) === band(y)).length, both.length)}  diff >= 25 points: ${diffs.filter((d) => d >= 25).length}`);
  const sig = both.filter((id) => byModel[a].get(id).significance === byModel[b].get(id).significance).length;
  console.log(`  same significance level ${pct(sig, both.length)}`);
}
