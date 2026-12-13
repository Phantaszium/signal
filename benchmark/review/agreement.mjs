// Agreement between the human relevance labels and the AI grades.
//   node benchmark/review/agreement.mjs <labelsDir>
// <labelsDir> holds one JSON file per label, as exported from the review
// page's "labels" collection ({grade: 0-3 | null, expert: bool, note}); the
// file name (without .json) is the item id. key.json holds the AI grades and
// is only read here, after labelling is finished.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const key = JSON.parse(readFileSync(join(here, "key.json"), "utf8"));
const dir = process.argv[2];
if (!dir) throw new Error("usage: node agreement.mjs <labelsDir>");

const labels = {};
for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const doc = JSON.parse(readFileSync(join(dir, f), "utf8"));
  labels[f.slice(0, -5)] = doc.data ?? doc;
}

const ids = Object.keys(key);
const missing = ids.filter((id) => !labels[id] || (labels[id].grade == null && !labels[id].expert));
const expert = ids.filter((id) => labels[id]?.expert);
const graded = ids.filter((id) => typeof labels[id]?.grade === "number" && !labels[id].expert);

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}% (${n}/${d})` : "n/a");
const rel = (g) => g >= 2;

function kappa(pairs) {
  const n = pairs.length;
  if (!n) return null;
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pa = pairs.filter(([a]) => a).length / n;
  const pb = pairs.filter(([, b]) => b).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}

function summary(set, label) {
  const exact = set.filter((id) => labels[id].grade === key[id].aiGrade).length;
  const within = set.filter((id) => Math.abs(labels[id].grade - key[id].aiGrade) <= 1).length;
  const k = kappa(set.map((id) => [rel(labels[id].grade), rel(key[id].aiGrade)]));
  console.log(`${label}: n=${set.length}  exact ${pct(exact, set.length)}  within one ${pct(within, set.length)}  binary(>=2) kappa ${k == null ? "n/a" : k.toFixed(2)}`);
}

console.log(`items ${ids.length}, graded ${graded.length}, expert review ${expert.length}, not done ${missing.length}`);
if (missing.length) console.log("not done:", missing.join(", "));
summary(graded, "all graded");

console.log("\nconfusion (rows = human grade, columns = AI grade 0..3)");
for (let h = 0; h <= 3; h++) {
  const row = [0, 1, 2, 3].map((a) => graded.filter((id) => labels[id].grade === h && key[id].aiGrade === a).length);
  console.log(`  human ${h}: ${row.map((n) => String(n).padStart(3)).join(" ")}`);
}

console.log("\nby stratum");
const strata = [...new Set(ids.flatMap((id) => key[id].strata))].sort();
for (const s of strata) summary(graded.filter((id) => key[id].strata.includes(s)), `  ${s}`);
console.log("\nby profile");
for (const p of [...new Set(ids.map((id) => key[id].profile))].sort()) summary(graded.filter((id) => key[id].profile === p), `  ${p}`);

console.log("\nscreen false negatives (screen said not_relevant, human grade >= 2)");
for (const id of graded) {
  const screen = key[id].sonnet ?? key[id].haiku;
  if (screen === "not_relevant" && rel(labels[id].grade)) console.log(`  ${id}  human ${labels[id].grade}  AI ${key[id].aiGrade}`);
}
console.log("\nlarge disagreements (|human - AI| >= 2)");
for (const id of graded) {
  const d = labels[id].grade - key[id].aiGrade;
  if (Math.abs(d) >= 2) console.log(`  ${id}  human ${labels[id].grade}  AI ${key[id].aiGrade}${labels[id].note ? `  note: ${labels[id].note}` : ""}`);
}
console.log("\nexpert review (excluded above)");
for (const id of expert) console.log(`  ${id}  AI ${key[id].aiGrade}${labels[id].grade != null ? `  tentative human ${labels[id].grade}` : ""}`);
