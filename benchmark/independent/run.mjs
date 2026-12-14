// Blind, independent relevance grading of the 62-paper review set by a
// non-Anthropic model. One request per paper, no shared conversation, papers
// sent in a seeded random order. Writes benchmark/independent/out/<name>.json.
//
//   node benchmark/independent/run.mjs --provider openai --model <id> \
//     --price-in <USD per 1M input> --price-out <USD per 1M output> \
//     --pass 1 --max-usd 8 [--limit 3] [--dry-run] [--concurrency 3]
//
// Keys come from OPENAI_API_KEY / GEMINI_API_KEY in the environment and are
// never printed or written. --dry-run makes no network calls and prints the
// estimated tokens instead. Safety refusals are recorded as such and are
// never retried or sent to another model.
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { INSTRUCTIONS, SCHEMA, loadItems, parseVerdict, shuffle, userMessage } from "./prompt.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
    return acc;
  }, []),
);
const provider = args.provider;
const model = args.model;
const pass = Number(args.pass ?? 1);
const dryRun = Boolean(args["dry-run"]);
const priceIn = Number(args["price-in"]);
const priceOut = Number(args["price-out"]);
const maxUsd = Number(args["max-usd"]);
const concurrency = Number(args.concurrency ?? 3);
if (!["openai", "gemini"].includes(provider) || !model) throw new Error("--provider openai|gemini and --model are required");
if (!dryRun && !(priceIn > 0 && priceOut > 0 && maxUsd > 0)) throw new Error("--price-in, --price-out and --max-usd are required (prices from the provider's pricing page)");

const { profiles, items } = loadItems();
// Seed depends on provider and pass only, so each evaluator and pass sees its own order.
const seed = parseInt(createHash("sha256").update(`${provider}:${pass}`).digest("hex").slice(0, 8), 16);
let order = shuffle(items, seed);
if (args.limit) order = order.slice(0, Number(args.limit));

const name = `${provider}-${model.replace(/[^a-z0-9.-]/gi, "_")}-pass${pass}${args.limit ? `-smoke${args.limit}` : ""}`;
const outDir = new URL("./out/", import.meta.url).pathname;
const outPath = `${outDir}${name}.json`;
if (!dryRun && existsSync(outPath) && !args.overwrite) throw new Error(`${outPath} exists; pass --overwrite to replace it`);

if (dryRun) {
  const chars = order.reduce((s, it) => s + INSTRUCTIONS.length + userMessage(profiles[it.profile], it).length, 0);
  console.log(`${order.length} requests, about ${Math.round(chars / 4)} input tokens in total (${Math.round(chars / 4 / order.length)} each); first in order: ${order.slice(0, 3).map((i) => i.id).join(", ")}`);
  console.log("\n--- example request ---\n" + INSTRUCTIONS + "\n\n" + userMessage(profiles[order[0].profile], order[0]));
  process.exit(0);
}

const KEY = provider === "openai" ? process.env.OPENAI_API_KEY : process.env.GEMINI_API_KEY;
if (!KEY) throw new Error(`${provider === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY"} is not set`);

class Transient extends Error {}

// Returns {kind: "ok"|"refusal"|"malformed"|"incomplete", text?, detail?, usage:{input, output, reasoning}}
async function callOpenAI(item) {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model,
      instructions: INSTRUCTIONS,
      input: userMessage(profiles[item.profile], item),
      text: { format: { type: "json_schema", name: "relevance", schema: SCHEMA, strict: true } },
      store: false,
    }),
  });
  if (res.status === 429 || res.status >= 500) throw new Transient(`http ${res.status}`);
  const body = await res.json();
  if (!res.ok) return { kind: "error", detail: `http ${res.status}: ${body?.error?.code ?? body?.error?.type ?? "error"}`, usage: { input: 0, output: 0, reasoning: 0 } };
  const usage = { input: body.usage?.input_tokens ?? 0, output: body.usage?.output_tokens ?? 0, reasoning: body.usage?.output_tokens_details?.reasoning_tokens ?? 0 };
  const content = (body.output ?? []).filter((o) => o.type === "message").flatMap((o) => o.content ?? []);
  const refusal = content.find((c) => c.type === "refusal");
  if (refusal) return { kind: "refusal", detail: String(refusal.refusal).slice(0, 300), usage };
  if (body.status === "incomplete") {
    const reason = body.incomplete_details?.reason ?? "unknown";
    return { kind: reason === "content_filter" ? "refusal" : "incomplete", detail: reason, usage };
  }
  const text = content.filter((c) => c.type === "output_text").map((c) => c.text).join("");
  return { kind: "ok", text, usage };
}

async function callGemini(item) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
      contents: [{ role: "user", parts: [{ text: userMessage(profiles[item.profile], item) }] }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA },
    }),
  });
  if (res.status === 429 || res.status >= 500) throw new Transient(`http ${res.status}`);
  const body = await res.json();
  if (!res.ok) return { kind: "error", detail: `http ${res.status}: ${body?.error?.status ?? "error"}`, usage: { input: 0, output: 0, reasoning: 0 } };
  const u = body.usageMetadata ?? {};
  // Thinking tokens are billed as output.
  const usage = { input: u.promptTokenCount ?? 0, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0), reasoning: u.thoughtsTokenCount ?? 0 };
  if (body.promptFeedback?.blockReason) return { kind: "refusal", detail: `prompt blocked: ${body.promptFeedback.blockReason}`, usage };
  const cand = body.candidates?.[0];
  const finish = cand?.finishReason ?? "none";
  if (["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"].includes(finish)) return { kind: "refusal", detail: finish, usage };
  if (finish !== "STOP") return { kind: "incomplete", detail: finish, usage };
  return { kind: "ok", text: (cand.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join(""), usage };
}

const call = provider === "openai" ? callOpenAI : callGemini;
const cost = (u) => (u.input * priceIn + u.output * priceOut) / 1e6;
let spent = 0;
let stopped = null;

async function grade(item) {
  const attempts = [];
  let transientTries = 0;
  let malformedTries = 0;
  for (;;) {
    if (spent >= maxUsd) {
      stopped ??= `spending cap $${maxUsd} reached`;
      return { status: "missing", detail: stopped, attempts };
    }
    const t0 = Date.now();
    let r;
    try {
      r = await call(item);
    } catch (e) {
      const transient = e instanceof Transient || e?.name === "TypeError"; // fetch network errors are TypeErrors
      attempts.push({ kind: transient ? "transient" : "error", detail: String(e.message).slice(0, 200), ms: Date.now() - t0 });
      if (transient && ++transientTries <= 4) {
        await new Promise((r) => setTimeout(r, 2000 * 2 ** transientTries));
        continue;
      }
      return { status: "missing", detail: `technical failure: ${e.message}`, attempts };
    }
    const usd = cost(r.usage);
    spent += usd;
    attempts.push({ kind: r.kind, detail: r.detail, ms: Date.now() - t0, ...r.usage, usd });
    if (r.kind === "refusal") return { status: "refused", detail: r.detail, attempts }; // never retried or rerouted
    if (r.kind === "error") return { status: "missing", detail: r.detail, attempts };
    const verdict = r.kind === "ok" ? parseVerdict(r.text) : null;
    if (verdict) return { status: "ok", ...verdict, attempts };
    if (++malformedTries <= 1) continue; // one retry for invalid or truncated output
    return { status: "missing", detail: `invalid structured output (${r.kind}${r.detail ? `: ${r.detail}` : ""})`, attempts };
  }
}

const results = new Array(order.length);
let next = 0;
async function worker() {
  while (next < order.length) {
    const i = next++;
    const item = order[i];
    const r = await grade(item);
    results[i] = { id: item.id, profile: item.profile, position: i, ...r, usd: r.attempts.reduce((s, a) => s + (a.usd ?? 0), 0), latencyMs: r.attempts.reduce((s, a) => s + a.ms, 0) };
    process.stdout.write(r.status === "ok" ? "." : r.status === "refused" ? "R" : "x");
  }
}
const started = new Date().toISOString();
await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
mkdirSync(outDir, { recursive: true });
writeFileSync(
  outPath,
  JSON.stringify({ provider, model, pass, seed, started, finished: new Date().toISOString(), priceIn, priceOut, maxUsd, stopped, totalUsd: spent, results }, null, 1),
);
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${name}: ok ${count("ok")}, refused ${count("refused")}, missing ${count("missing")}; $${spent.toFixed(4)}${stopped ? `; STOPPED: ${stopped}` : ""}\n-> ${outPath}`);
