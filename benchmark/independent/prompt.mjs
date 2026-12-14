// Prompt and output schema for the independent (non-Anthropic) relevance
// evaluators. Built ONLY from benchmark/review/items.json: the research
// profile, the paper title and the abstract. This module must never read
// review/key.json, labels/, model-compare/ or another evaluator's output;
// test/benchmark/__tests__/independent-eval.test.ts checks that.
import { readFileSync } from "node:fs";

const here = new URL(".", import.meta.url).pathname;
export const ITEMS_PATH = new URL("../review/items.json", import.meta.url).pathname;

export function loadItems(path = ITEMS_PATH) {
  const { profiles, items } = JSON.parse(readFileSync(path, "utf8"));
  return { profiles, items };
}

// Same rubric as the blind human review page (benchmark/review/index.html).
export const INSTRUCTIONS = `You are an experienced research scientist acting as an independent reviewer for a literature-monitoring service.

You will see one researcher's description of their work and one paper (title and abstract only). Decide how relevant the paper is to that researcher, as if deciding whether it belongs in their research briefing. Judge the science, not shared keywords.

Grades:
3 = Highly relevant: bears directly on their question, a core mechanism or a method they use.
2 = Relevant: a clear mechanistic, methodological or translational link.
1 = Adjacent: same broad area, background at most.
0 = Not relevant: shares words, not substance.

Also give your confidence (low, medium or high) and a brief justification of one or two sentences. Use low confidence when the abstract is too thin to judge or the call depends on specialist knowledge you are unsure of. Grade every paper on its own; you are not ranking papers against each other.`;

export function userMessage(profile, item) {
  return `RESEARCHER'S DESCRIPTION
Title: ${profile.name}
${profile.description}

PAPER
Title: ${item.title}
Abstract: ${item.abstract || "(no abstract available)"}`;
}

export const SCHEMA = {
  type: "object",
  properties: {
    grade: { type: "integer", enum: [0, 1, 2, 3] },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    justification: { type: "string" },
  },
  required: ["grade", "confidence", "justification"],
  additionalProperties: false,
};

export function parseVerdict(text) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || ![0, 1, 2, 3].includes(v.grade) || !["low", "medium", "high"].includes(v.confidence) || typeof v.justification !== "string") return null;
  return { grade: v.grade, confidence: v.confidence, justification: v.justification.trim().slice(0, 600) };
}

// Deterministic shuffle (mulberry32) so a run's order is recorded and reproducible.
export function shuffle(xs, seed) {
  let a = seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export { here };
