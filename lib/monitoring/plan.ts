/**
 * Pure planning for a monitoring run: which date window each topic is
 * searched over, and how the run's AI budget is shared between topics.
 * No I/O here, so it is unit-tested directly.
 */

import type { MonitoringTopic, Publication } from "@/lib/types";

const DAY = 86_400_000;

/**
 * A new topic's first check ("initial discovery") looks back this far, so a
 * niche topic does not start empty. What it finds is labelled as existing
 * literature, not as new developments (see lib/discovery/novelty.ts).
 */
export const BACKFILL_DAYS = 90;
/** Later checks re-read at least this much, to catch records indexed late. */
const MIN_LOOKBACK_DAYS = 2;
/** And never more than this, even after a long gap. */
const MAX_LOOKBACK_DAYS = 14;
/** A topic that was never checked but already backfilled (should not happen) reads a week. */
const DEFAULT_LOOKBACK_DAYS = 7;

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface TopicWindow {
  from: string;
  to: string;
  backfill: boolean;
}

/**
 * The window a topic is searched over. Overlapping the previous check is
 * deliberate and free: records already assessed are skipped before the AI.
 */
export function topicWindow(topic: Pick<MonitoringTopic, "backfilledAt" | "lastCheckedAt">, now: number): TopicWindow {
  const to = isoDay(now);
  if (!topic.backfilledAt) return { from: isoDay(now - BACKFILL_DAYS * DAY), to, backfill: true };
  if (!topic.lastCheckedAt) return { from: isoDay(now - DEFAULT_LOOKBACK_DAYS * DAY), to, backfill: false };
  const since = Date.parse(topic.lastCheckedAt) - DAY;
  const from = Math.max(now - MAX_LOOKBACK_DAYS * DAY, Math.min(since, now - MIN_LOOKBACK_DAYS * DAY));
  return { from: isoDay(from), to, backfill: false };
}

/** Shift an ISO day back by `days`. */
export function daysBefore(iso: string, days: number): string {
  return isoDay(Date.parse(`${iso}T00:00:00Z`) - days * DAY);
}

export interface Candidate {
  publication: Publication;
  /** Hybrid ranking score, 0-100 (the column is still called prefilter_score). */
  prefilter: number;
  /** The topic the record was retrieved and matched for. */
  topicId: string;
  /** Already assessed, but only before this topic existed: assess again. */
  reassess?: boolean;
  /** The search angle it best represents; candidates are spread across angles. */
  angle?: string | null;
  /** Brought in only by the exploratory angle or semantic similarity. */
  exploratory?: boolean;
  /** Ranked below an earlier run's limit and carried forward to this one. */
  carried?: boolean;
  /** The cheap screen's verdict when it passed the record on (stored as evaluations.triage). */
  triage?: Record<string, unknown>;
  /** When it was first ranked (epoch ms), for carried candidates. */
  firstSeenAt?: number;
  /** Found in a topic's first look-back (existing literature) or in monitoring. */
  discovery?: "initial" | "monitoring";
  /** The topic version it was ranked against. */
  profileHash?: string;
}

/** In each topic's queue, one slot in this many goes to an exploratory candidate when there is one. */
export const EXPLORATORY_EVERY = 7;
/** How strongly a further pick from an already-represented angle is discounted. */
const ANGLE_PENALTY = 0.35;
/** Title-word overlap above which two records are treated as the same development. */
export const NEAR_DUPLICATE_JACCARD = 0.7;

const titleWords = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .replace(/<[^>]+>/g, " ")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2),
  );

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * Drop records that report the same development as a better-ranked one: a
 * preprint and its published version under different DOIs, a record and its
 * erratum, the same abstract indexed twice. Input must be sorted best-first.
 */
export function dropNearDuplicates(sorted: Candidate[]): { kept: Candidate[]; duplicates: number } {
  const kept: Candidate[] = [];
  const keptWords: Set<string>[] = [];
  let duplicates = 0;
  for (const c of sorted) {
    const words = titleWords(c.publication.title);
    if (words.size >= 4 && keptWords.some((w) => jaccard(w, words) >= NEAR_DUPLICATE_JACCARD)) {
      duplicates += 1;
      continue;
    }
    kept.push(c);
    keptWords.push(words);
  }
  return { kept, duplicates };
}

/**
 * Order one topic's candidates for assessment: best first, but each further
 * pick from an angle that is already represented is discounted, so twenty
 * clinical papers cannot crowd out the one structural paper. One slot in
 * EXPLORATORY_EVERY is held for the best exploratory candidate.
 */
export function diversify(candidates: Candidate[]): Candidate[] {
  const targeted = candidates.filter((c) => !c.exploratory);
  const exploratory = candidates.filter((c) => c.exploratory).sort((a, b) => b.prefilter - a.prefilter);
  const counts = new Map<string, number>();
  const ordered: Candidate[] = [];
  const pool = [...targeted];
  while (pool.length) {
    let best = 0;
    let bestValue = -Infinity;
    pool.forEach((c, i) => {
      const value = c.prefilter / (1 + ANGLE_PENALTY * (counts.get(c.angle ?? "") ?? 0));
      if (value > bestValue) {
        bestValue = value;
        best = i;
      }
    });
    const [pick] = pool.splice(best, 1);
    counts.set(pick.angle ?? "", (counts.get(pick.angle ?? "") ?? 0) + 1);
    ordered.push(pick);
    if (ordered.length % EXPLORATORY_EVERY === EXPLORATORY_EVERY - 1 && exploratory.length) {
      ordered.push(exploratory.shift()!);
    }
  }
  return [...ordered, ...exploratory];
}

/**
 * Pick which candidates are assessed this run. Each topic's candidates are
 * deduplicated and diversified, then taken round-robin across topics, so a
 * broad topic with hundreds of matches cannot use up the budget of a narrow
 * one. Returns the chosen candidates, and per topic the candidates left over
 * the limit (to carry forward) and the near-duplicates removed.
 */
export function allocateCandidates(
  perTopic: Map<string, Candidate[]>,
  cap: number,
): {
  chosen: Candidate[];
  deferred: Map<string, number>;
  leftover: Map<string, Candidate[]>;
  duplicates: Map<string, number>;
} {
  const duplicates = new Map<string, number>();
  const queues = [...perTopic.entries()].map(([topicId, list]) => {
    const { kept, duplicates: d } = dropNearDuplicates([...list].sort((a, b) => b.prefilter - a.prefilter));
    duplicates.set(topicId, d);
    return { topicId, list: diversify(kept) };
  });
  const chosen: Candidate[] = [];
  const taken = new Set<string>();
  let progress = true;
  while (chosen.length < cap && progress) {
    progress = false;
    for (const q of queues) {
      if (chosen.length >= cap) break;
      while (q.list.length) {
        const next = q.list.shift()!;
        // A record new to two topics is assessed once, for the first to reach it.
        if (taken.has(next.publication.id)) continue;
        taken.add(next.publication.id);
        chosen.push(next);
        progress = true;
        break;
      }
    }
  }
  const leftover = new Map(queues.map((q) => [q.topicId, q.list.filter((c) => !taken.has(c.publication.id))]));
  const deferred = new Map([...leftover].map(([id, list]) => [id, list.length]));
  return { chosen, deferred, leftover, duplicates };
}

/** Papers a new topic's look-back assesses while the student waits; the rest go to the batch. */
export const LOOKBACK_IMMEDIATE = 10;

/**
 * Split a look-back's eligible candidates (those the screen passed, within
 * the assessment budget) into the ones assessed now and the ones sent to the
 * half-price batch. Priority: what the screen called relevant, then what it
 * was unsure about, then screen-audit samples; within each, the hybrid
 * ranking score. Nothing is dropped: every candidate is in one of the lists.
 */
export function splitLookback<C extends Pick<Candidate, "prefilter" | "triage">>(
  eligible: C[],
  immediate = LOOKBACK_IMMEDIATE,
): { now: C[]; later: C[] } {
  const tier = (c: C) => (c.triage?.audit ? 2 : c.triage?.decision === "relevant" || !c.triage ? 0 : 1);
  const ordered = eligible
    .map((c, i) => ({ c, i }))
    .sort((a, b) => tier(a.c) - tier(b.c) || b.c.prefilter - a.c.prefilter || a.i - b.i)
    .map((x) => x.c);
  return { now: ordered.slice(0, immediate), later: ordered.slice(immediate) };
}
