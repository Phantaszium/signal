/**
 * Hybrid relevance ranking: the stage between retrieval and AI assessment.
 *
 * Its job is to put the most promising records first, not to decide
 * relevance; the AI does that. So the bar to stay in the running is low, and
 * no single feature can dominate:
 *
 *   semantic   similarity of the record to the topic description, and to its
 *              best-matching angle (embeddings; TF-IDF when unavailable)
 *   coverage   how many of the topic's search angles the record satisfies
 *   lexical    keyword phrases present (counted once each, never by frequency)
 *   centrality whether a matched concept is in the title, i.e. the subject
 *   entities   tracked genes, organisms, diseases
 *   methods    techniques the student uses
 *
 * Pure and synchronous: embeddings are fetched by the caller and passed in.
 */

import { angleMatches, foldText, termMatches, type SearchAngle, type SearchStrategy } from "@/lib/discovery/angles";
import type { Publication, Sensitivity, TopicProfile } from "@/lib/types";

export interface SemanticInput {
  /** Cosine similarity of the record to the topic description. */
  description: number;
  /** Cosine similarity to each angle, by angle id. */
  angles: Record<string, number>;
}

export interface HybridComponents {
  semantic: number;
  angleSemantic: number;
  coverage: number;
  lexical: number;
  centrality: number;
  entities: number;
  methods: number;
}

export interface HybridResult {
  /** 0-100. */
  score: number;
  passes: boolean;
  excludedBy: string | null;
  /** Angles whose Boolean query the record satisfies (retrieved by or matched locally). */
  angles: string[];
  /** The angle it best represents, for diversity. */
  primaryAngle: string | null;
  /** Only the exploratory angle, or nothing but semantic similarity, brought it in. */
  exploratory: boolean;
  /** "embedding" when semantic scores came from embeddings, else "lexical". */
  mode: "embedding" | "lexical";
  components: HybridComponents;
  matched: string[];
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/**
 * Map raw cosine to 0-1. Embedding cosines between unrelated scientific
 * abstracts sit around 0.2-0.3 and close matches 0.6+; TF-IDF cosines are
 * much smaller. Calibrated on the benchmark set (docs/discovery-pipeline.md).
 */
export const CALIBRATION = {
  embedding: { floor: 0.3, span: 0.35 },
  lexical: { floor: 0.02, span: 0.22 },
} as const;

const WEIGHTS = {
  embedding: { semantic: 0.3, angleSemantic: 0.15, coverage: 0.2, lexical: 0.1, centrality: 0.1, entities: 0.075, methods: 0.075 },
  lexical: { semantic: 0.3, angleSemantic: 0, coverage: 0.25, lexical: 0.15, centrality: 0.15, entities: 0.075, methods: 0.075 },
} as const;

/**
 * Score a record needs when nothing but the exploratory angle or semantic
 * similarity brought it in. Records that satisfy a targeted angle always go
 * on to ranking: they already met an AND query.
 */
export const EXPLORATORY_FLOOR: Record<Sensitivity, number> = { broad: 30, balanced: 38, strict: 48 };
/** Semantic similarity (0-1, calibrated) that admits a record matching no angle at all. */
const SEMANTIC_ONLY_MIN: Record<Sensitivity, number> = { broad: 0.55, balanced: 0.65, strict: 0.75 };

export interface RankContext {
  profile: TopicProfile;
  strategy: SearchStrategy;
  sensitivity: Sensitivity;
}

const coverageOf = (targeted: number, exploratory: boolean) =>
  targeted >= 3 ? 1 : targeted === 2 ? 0.85 : targeted === 1 ? 0.6 : exploratory ? 0.3 : 0;

export function rankRecord(
  pub: Publication,
  ctx: RankContext,
  opts: { retrievedBy?: Iterable<string>; semantic?: SemanticInput | null; lexicalSimilarity?: number } = {},
): HybridResult {
  const { profile, strategy, sensitivity } = ctx;
  const title = foldText(pub.title);
  const text = foldText([pub.title, pub.abstract, ...pub.tags].join(" "));

  const excludedBy = profile.exclusions.find((e) => termMatches(text, e)) ?? null;

  const kindOf = new Map(strategy.angles.map((a) => [a.id, a.kind]));
  const matchedAngles = new Set<string>();
  for (const id of opts.retrievedBy ?? []) if (kindOf.has(id)) matchedAngles.add(id);
  for (const a of strategy.angles) if (!matchedAngles.has(a.id) && angleMatches(text, a)) matchedAngles.add(a.id);
  const targeted = [...matchedAngles].filter((id) => kindOf.get(id) !== "exploratory");
  const viaExploratory = matchedAngles.size > targeted.length;

  // Lexical: each phrase counts once; a title hit counts double.
  const phrases = [...profile.keywords, ...profile.synonyms];
  const phraseHits = phrases.filter((k) => termMatches(text, k));
  const titleHits = phraseHits.filter((k) => termMatches(title, k));
  const lexical = clamp01(1 - Math.exp(-(phraseHits.length + titleHits.length) / 2.5));

  // Centrality: is a concept of a matched angle the subject (in the title)?
  const matchedAngleObjs = strategy.angles.filter((a) => matchedAngles.has(a.id));
  const conceptInTitle = matchedAngleObjs.some((a) => a.groups.some((g) => g.some((t) => termMatches(title, t))));
  const centrality = titleHits.length || conceptInTitle ? 1 : matchedAngleObjs.length || phraseHits.length ? 0.35 : 0;

  const entityHits = [...profile.genes, ...profile.organisms, ...profile.diseases].filter((e) => termMatches(text, e));
  const methodHits = profile.techniques.filter((t) => termMatches(text, t));
  const entities = clamp01(entityHits.length * 0.5);
  const methods = clamp01(methodHits.length * 0.5);

  const mode = opts.semantic ? "embedding" : "lexical";
  const cal = CALIBRATION[mode];
  const norm = (cos: number) => clamp01((cos - cal.floor) / cal.span);
  const semantic = opts.semantic ? norm(opts.semantic.description) : norm(opts.lexicalSimilarity ?? 0);
  const angleSims = opts.semantic ? Object.entries(opts.semantic.angles) : [];
  const bestAngle = angleSims.reduce<[string, number] | null>((best, cur) => (!best || cur[1] > best[1] ? cur : best), null);
  const angleSemantic = bestAngle ? norm(bestAngle[1]) : 0;

  const components: HybridComponents = {
    semantic,
    angleSemantic,
    coverage: coverageOf(targeted.length, viaExploratory),
    lexical,
    centrality,
    entities,
    methods,
  };
  const w = WEIGHTS[mode];
  const score = Math.round(
    100 *
      (w.semantic * components.semantic +
        w.angleSemantic * components.angleSemantic +
        w.coverage * components.coverage +
        w.lexical * components.lexical +
        w.centrality * components.centrality +
        w.entities * components.entities +
        w.methods * components.methods),
  );

  // Diversity bucket: the targeted angle it matches that is semantically
  // closest, else the first targeted one, else exploratory.
  const simOf = (id: string) => opts.semantic?.angles[id] ?? 0;
  const primaryAngle =
    targeted.sort((a, b) => simOf(b) - simOf(a))[0] ??
    [...matchedAngles][0] ??
    (bestAngle && semantic >= SEMANTIC_ONLY_MIN[sensitivity] ? bestAngle[0] : null);

  const exploratory = targeted.length === 0;
  const admitted =
    targeted.length > 0 ||
    (viaExploratory && score >= EXPLORATORY_FLOOR[sensitivity]) ||
    (semantic >= SEMANTIC_ONLY_MIN[sensitivity] && score >= EXPLORATORY_FLOOR[sensitivity]);

  return {
    score: Math.max(0, Math.min(100, score)),
    passes: admitted && !excludedBy,
    excludedBy,
    angles: [...matchedAngles],
    primaryAngle,
    exploratory,
    mode,
    components,
    matched: [...new Set([...phraseHits, ...entityHits, ...methodHits])],
  };
}

// ------------------------------------------------------------- similarity

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length && i < b.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const STOP = new Set(
  "a an and are as at be by for from has have in into is it its of on or that the their this to was were which with we our these those using use used than between via can may also not no study studies results result show shows shown here".split(
    " ",
  ),
);

export function tokens(text: string): string[] {
  return foldText(text)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOP.has(t));
}

/**
 * TF-IDF cosine of each document against a query, with IDF from the
 * documents themselves. The fallback "semantic" signal when embeddings are
 * unavailable: it rewards shared distinctive vocabulary, not term counts.
 */
export function tfidfSimilarities(query: string, docs: string[]): number[] {
  const docTokens = docs.map(tokens);
  const df = new Map<string, number>();
  for (const ts of docTokens) for (const t of new Set(ts)) df.set(t, (df.get(t) ?? 0) + 1);
  const n = docs.length + 1;
  const idf = (t: string) => Math.log((n + 1) / ((df.get(t) ?? 0) + 1)) + 1;
  const vec = (ts: string[]) => {
    const tf = new Map<string, number>();
    for (const t of ts) tf.set(t, (tf.get(t) ?? 0) + 1);
    const v = new Map<string, number>();
    for (const [t, c] of tf) v.set(t, (1 + Math.log(c)) * idf(t));
    return v;
  };
  const q = vec(tokens(query));
  const qn = Math.sqrt([...q.values()].reduce((s, x) => s + x * x, 0));
  return docTokens.map((ts) => {
    const d = vec(ts);
    let dot = 0;
    for (const [t, x] of q) dot += x * (d.get(t) ?? 0);
    const dn = Math.sqrt([...d.values()].reduce((s, x) => s + x * x, 0));
    return qn && dn ? dot / (qn * dn) : 0;
  });
}

/** The text a topic is compared against: what the student wrote, not the term lists. */
export function topicQueryText(profile: TopicProfile, context?: string): string {
  return [profile.program, profile.description, profile.keywords.join(", "), context].filter(Boolean).join("\n");
}

export function angleQueryText(angle: SearchAngle): string {
  return `${angle.label}: ${angle.groups.map((g) => g.join(" or ")).join("; ")}`;
}
