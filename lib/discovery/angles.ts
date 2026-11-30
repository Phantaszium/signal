/**
 * Search angles: how a topic is turned into searches.
 *
 * An angle is one dimension of a student's research ("Molecular mechanisms",
 * "Computational methods") written as a Boolean query: an AND of concept
 * groups, where each group ORs genuine synonyms of one concept.
 *
 *   [["hemoglobin", "haemoglobin"], ["allostery", "cooperativity"]]
 *   →  (hemoglobin OR haemoglobin) AND (allostery OR cooperativity)
 *
 * Every record a source returns for an angle has, by construction, every
 * concept of that angle in its title or abstract. That is what replaces the
 * old single OR of every term, where one broad term ("hemoglobin") retrieved
 * hundreds of records that shared nothing else with the project.
 *
 * Everything in this module is pure, so query construction is unit-tested
 * against each source's syntax.
 */

import { createHash } from "node:crypto";
import type { TopicProfile } from "@/lib/types";

export type AngleKind =
  /** The research question itself. */
  | "core"
  /** Mechanisms, structures, pathways the question rests on. */
  | "mechanism"
  /** Methods and techniques central to the project. */
  | "method"
  /** Clinical, therapeutic or applied directions. */
  | "application"
  /** Broader, deliberately looser search for unexpected but related work. */
  | "exploratory";

export interface SearchAngle {
  /** Stable within a strategy: a short slug. */
  id: string;
  label: string;
  kind: AngleKind;
  /** AND of groups; each group is an OR of synonyms. */
  groups: string[][];
}

export interface SearchStrategy {
  version: 1;
  /** Hash of the topic fields the strategy was built from; a change invalidates it. */
  profileHash: string;
  angles: SearchAngle[];
  /** "ai": written by the model; "derived": built from the topic's terms without AI. */
  origin: "ai" | "derived";
  model?: string;
  generatedAt: string;
}

export const MAX_ANGLES = 10;
const MAX_GROUPS = 3;
const MAX_TERMS_PER_GROUP = 6;

// ------------------------------------------------------------ hashing

/** The topic fields a strategy depends on. Anything else (sensitivity, sources) does not change the searches. */
export function profileHash(p: TopicProfile): string {
  const norm = (xs: string[]) => [...xs].map((x) => x.trim().toLowerCase()).sort();
  const basis = {
    program: p.program.trim().toLowerCase(),
    description: p.description.trim(),
    keywords: norm(p.keywords),
    synonyms: norm(p.synonyms),
    genes: norm(p.genes),
    organisms: norm(p.organisms),
    diseases: norm(p.diseases),
    techniques: norm(p.techniques),
  };
  return createHash("sha256").update(JSON.stringify(basis)).digest("hex").slice(0, 16);
}

export function strategyIsCurrent(s: SearchStrategy | null | undefined, p: TopicProfile): s is SearchStrategy {
  return Boolean(s && s.version === 1 && s.angles.length && s.profileHash === profileHash(p));
}

// ------------------------------------------------------- normalisation

const clean = (t: string) => t.replace(/["“”()[\]{}]/g, " ").replace(/\s+/g, " ").trim();

/** Drop empty and duplicate terms and groups; cap sizes. Never throws. */
export function normalizeAngles(angles: SearchAngle[]): SearchAngle[] {
  const out: SearchAngle[] = [];
  const seenQueries = new Set<string>();
  const seenIds = new Set<string>();
  for (const a of angles) {
    const groups = a.groups
      .map((g) => {
        const seen = new Set<string>();
        return g
          .map(clean)
          .filter((t) => t.length > 1 && t.length <= 80)
          .filter((t) => (seen.has(t.toLowerCase()) ? false : (seen.add(t.toLowerCase()), true)))
          .slice(0, MAX_TERMS_PER_GROUP);
      })
      .filter((g) => g.length)
      .slice(0, MAX_GROUPS);
    if (!groups.length) continue;
    const key = groups
      .map((g) => g.map((t) => t.toLowerCase()).sort().join("|"))
      .sort()
      .join("&");
    if (seenQueries.has(key)) continue;
    seenQueries.add(key);
    let id = (a.id || a.label).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "angle";
    while (seenIds.has(id)) id = `${id}-${seenIds.size}`;
    seenIds.add(id);
    out.push({ id, label: clean(a.label).slice(0, 60) || id, kind: a.kind, groups });
  }
  return out.slice(0, MAX_ANGLES);
}

/**
 * A strategy built from the topic's own terms, for when the AI is unavailable
 * and for topics created before angles existed. Each keyword phrase becomes
 * its own angle, ORed with its synonyms; entities only join as a second
 * concept, never alone. It is never broader than the old single OR query.
 */
export function deriveStrategy(p: TopicProfile, now = new Date()): SearchStrategy {
  const angles: SearchAngle[] = p.keywords.map((k, i) => ({
    id: `k${i + 1}`,
    label: k,
    kind: i === 0 ? "core" : "mechanism",
    groups: [[k]],
  }));
  // Synonyms are alternatives of keyword phrases: one angle covering them all.
  if (p.synonyms.length) angles.push({ id: "syn", label: "Alternative names", kind: "core", groups: [p.synonyms] });
  // A gene or organism is only searched together with a keyword concept.
  const anchor = p.keywords.slice(0, 4);
  const entities = [...p.genes.slice(0, 5), ...p.organisms.slice(0, 3)];
  if (entities.length && anchor.length) {
    angles.push({ id: "entities", label: "Genes and organisms", kind: "core", groups: [entities, anchor] });
  }
  if (p.techniques.length && anchor.length) {
    angles.push({ id: "methods", label: "Methods", kind: "method", groups: [p.techniques.slice(0, 5), anchor] });
  }
  if (p.diseases.length && anchor.length) {
    angles.push({ id: "applications", label: "Applications", kind: "application", groups: [p.diseases.slice(0, 3), anchor] });
  }
  return {
    version: 1,
    profileHash: profileHash(p),
    angles: normalizeAngles(angles),
    origin: "derived",
    generatedAt: now.toISOString(),
  };
}

// ----------------------------------------------------- source syntax

const quote = (t: string) => `"${clean(t)}"`;

/** PubMed: (("a"[tiab] OR "b"[tiab]) AND ("c"[tiab])) over an entry-date window. */
export function pubmedQuery(angle: SearchAngle, from: string, to: string): string {
  const groups = angle.groups.map((g) => `(${g.map((t) => `${quote(t)}[Title/Abstract]`).join(" OR ")})`);
  const day = (iso: string) => iso.replace(/-/g, "/");
  return `(${groups.join(" AND ")}) AND ("${day(from)}"[EDAT] : "${day(to)}"[EDAT])`;
}

/** Europe PMC: TITLE_ABS fields; `extra` adds source and date filters. */
export function europePmcQuery(angle: SearchAngle, extra: string): string {
  const groups = angle.groups.map((g) => `(${g.map((t) => `TITLE_ABS:${quote(t)}`).join(" OR ")})`);
  return `(${groups.join(" AND ")}) AND ${extra}`;
}

/** ClinicalTrials.gov `query.term` (Essie syntax). Multi-word terms are quoted as phrases. */
export function trialsQuery(angle: SearchAngle): string {
  const term = (t: string) => (/\s/.test(clean(t)) ? quote(t) : clean(t));
  return angle.groups.map((g) => `(${g.map(term).join(" OR ")})`).join(" AND ");
}

/** Zenodo (Elasticsearch query string) over title and description. */
export function zenodoQuery(angle: SearchAngle): string {
  return angle.groups.map((g) => `(${g.map(quote).join(" OR ")})`).join(" AND ");
}

/** Human-readable form, for diagnostics and the topic page. */
export function describeAngle(angle: SearchAngle): string {
  return angle.groups.map((g) => (g.length > 1 ? `(${g.join(" OR ")})` : g[0])).join(" AND ");
}

// ------------------------------------------------------ local matching

/** Lowercase and fold British spellings and hyphens, so text and terms compare equal. */
export function foldText(s: string): string {
  return s
    .toLowerCase()
    .replace(/ae/g, "e")
    .replace(/oe/g, "e")
    .replace(/[-‐‑–—/]/g, " ")
    .replace(/\s+/g, " ");
}

const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const termRegex = new Map<string, RegExp>();

/**
 * Whole-word, case- and spelling-insensitive match, allowing a plural "s" or
 * "es" at the end. A short gene symbol like "MET" does not match "metastatic".
 */
export function termMatches(foldedText: string, term: string): boolean {
  const t = foldText(clean(term)).trim();
  if (!t) return false;
  let re = termRegex.get(t);
  if (!re) {
    re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(t)}(e?s)?($|[^a-z0-9])`);
    termRegex.set(t, re);
  }
  return re.test(foldedText);
}

/**
 * Evaluate an angle's Boolean query against a record's text, the way the
 * sources do. Used for records that were not searched per topic (the shared
 * bioRxiv/medRxiv feeds) and to tell which angles a record satisfies.
 */
export function angleMatches(foldedText: string, angle: SearchAngle): boolean {
  return angle.groups.every((g) => g.some((t) => termMatches(foldedText, t)));
}

/** Clinical or therapeutic research: trial registries and regulatory news are worth following by default. */
export function looksClinical(p: TopicProfile): boolean {
  const text = `${p.program} ${p.description} ${p.keywords.join(" ")}`.toLowerCase();
  return p.diseases.length > 0 || /clinic|therap|treatment|drug|patient|trial|pharma|disease|disorder/.test(text);
}
