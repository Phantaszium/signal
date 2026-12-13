import type { SourceKey } from "@/lib/types";

/**
 * What a monitoring run records, per topic and per source, so that "nothing
 * found" can always be told apart from "could not check" and from "found
 * things, none relevant". Stored as JSON on monitor_runs.diagnostics.
 */

export type SourceStatus =
  /** Queried and read in full. */
  | "ok"
  /** Queried, but more records matched than were read (result or time limit). */
  | "partial"
  /** Could not be queried; nothing from it was checked. */
  | "failed";

export interface SourceCheck {
  status: SourceStatus;
  /** Records the source reported for the query and window. */
  scanned: number;
  /** Records actually read. */
  fetched: number;
  /** Records from this source that passed the topic's filter. */
  matched: number;
  /**
   * The bioRxiv/medRxiv feeds are read once per run and shared by every
   * topic, rather than searched per topic.
   */
  shared?: boolean;
  note?: string;
}

export interface TopicCheck {
  topicId: string;
  name: string;
  window: { from: string; to: string };
  /** This run was the topic's first, longer look-back. */
  backfill: boolean;
  sources: Partial<Record<SourceKey, SourceCheck>>;
  /** Records the topic-specific searches returned (not counting the shared feeds). */
  fetched: number;
  /** Unique records that passed the topic's filter, across all sources. */
  matched: number;
  /** Records ruled out by the topic's exclusion terms. */
  excluded: number;
  /** Matched records already assessed in an earlier run, so not paid for again. */
  alreadyAssessed: number;
  /** New matched records sent for AI assessment in this run. */
  queued: number;
  /**
   * Their ids. The AI may file a record under a different topic than the one
   * it was retrieved for; this keeps "assessed" counted against the topic
   * that searched for it. Absent on runs recorded before it was added.
   */
  queuedIds?: string[];
  /**
   * New matched records ranked below this run's assessment limit. Those still
   * inside a later check's window get another chance; older ones do not.
   */
  deferred: number;
  // --- Hybrid discovery (absent on earlier runs) ---
  /** Where the search angles came from: written by AI, or derived from the terms. */
  strategy?: "ai" | "derived";
  /** Whether ranking used embeddings or fell back to lexical similarity. */
  ranking?: "embedding" | "lexical";
  /** Per angle: what each source returned, how many passed ranking, how many were queued. */
  angles?: AngleCheck[];
  /** Records removed as duplicates: same id or DOI across sources, or the same development under two records. */
  duplicates?: number;
  /** Retrieved records that did not pass ranking (matched no angle and were not similar enough). */
  belowFloor?: number;
  /** Candidates carried in from earlier runs' leftovers. */
  carriedIn?: number;
  /**
   * Eligible look-back candidates sent to the half-price batch instead of
   * being assessed while the student waits; collected by the daily finalize.
   */
  batched?: number;
  /**
   * Assessments that failed for good (safety refusal, invalid request,
   * unreadable after a retry). Counted in failedKinds, but not in
   * failedAssessments: they are not retried, so they do not leave the topic
   * unchecked.
   */
  finalFailures?: number;
  /** Candidates over this run's limit, carried forward to the next run. */
  carriedOut?: number;
  /** Highest ranking score among candidates left unassessed. */
  bestDeferredScore?: number;
  // Filled in when the run's assessments are complete.
  assessed?: number;
  failedAssessments?: number;
  developments?: number;
  highPriority?: number;
  /** Assessed records below the relevance threshold, by the AI's kind of relevance. */
  rejected?: Partial<Record<string, number>>;
  /** Estimated AI cost of this topic's assessments, in US dollars. */
  costUsd?: number;
  /** Failed assessments by kind of failure (no_credit, rate_limited, ...). */
  failedKinds?: Partial<Record<string, number>>;
  /** Assessments filed under this topic with relevance ≥ 75 ("directly relevant"). */
  highlyRelevant?: number;
  // --- Cheap relevance screen (absent when it is off, and on earlier runs) ---
  /** Candidates the cheap screen looked at. */
  triaged?: number;
  /** Of those, ruled out without a full assessment. */
  screenedOut?: number;
  /** Ruled out, by the screen's kind of relevance (superficial, unrelated, ...). */
  screenedKinds?: Partial<Record<string, number>>;
  /** Unsure on the cheap model, so a stronger model decided. */
  escalated?: number;
  /** Could not be screened, so passed to the full assessment anyway. */
  screenFailedOpen?: number;
}

export interface AngleCheck {
  id: string;
  label: string;
  kind: string;
  /** The query, human-readable. */
  query: string;
  /** Per source: records matching, records read, whether the search failed. */
  sources: Partial<Record<SourceKey, { count: number; read: number; failed: boolean }>>;
  /** Records from this angle that passed ranking. */
  matched: number;
  /** Of those, queued for assessment this run. */
  queued: number;
}

export interface RunDiagnostics {
  /** Topic ids in the order they were labelled (T1, T2...) for the AI. */
  topicOrder: string[];
  topics: TopicCheck[];
  durationMs?: number;
  /**
   * Set when the AI service failed for the run as a whole (no credit,
   * spending limit, rate limit...), so the run is reported as "could not
   * assess", never as "nothing relevant".
   */
  aiFailure?: { kind: string; count: number };
  /**
   * Set on the run that holds the batched part of an onboarding look-back:
   * the id of the look-back run it came from. Its completion does not move
   * the topic's monitoring window.
   */
  deferredFrom?: string;
}

/** "onboarding": a new topic's first 90-day look-back, started when it is created. */
export type RunMode = "scheduled" | "manual" | "onboarding";
export type RunStatus = "running" | "evaluating" | "complete" | "failed";

export interface RunRecord {
  id: string;
  userId: string;
  mode: RunMode;
  status: RunStatus;
  diagnostics: RunDiagnostics;
  batchId: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}
