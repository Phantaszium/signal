import "server-only";

/**
 * Shared HTTP plumbing for the ingestion adapters.
 *
 * Every adapter runs against one shared deadline (epoch ms) so a slow source
 * cannot push the whole ingestion past the serverless function limit.
 */

import type { Publication } from "@/lib/types";

/** Below this, there is not enough time left for a request to be useful. */
const MIN_USEFUL_MS = 300;

/** What one source returned for a time window. */
export interface SourceResult {
  publications: Publication[];
  /** Records the source reported/returned for the window, before any filtering. */
  scanned: number;
  /**
   * False when the source had more matching records than were read, because
   * of a result limit or the time budget. Monitoring status reports this.
   */
  complete?: boolean;
  /** Why the result is incomplete, in a sentence a user can read. */
  note?: string;
}

/** What one source returned for a set of search angles. */
export interface AngleSourceResult extends SourceResult {
  /** For each returned record, the angles whose search returned it. */
  angleIds: Map<string, string[]>;
  /** Per angle: records matching, records read, and whether the search failed. */
  perAngle: Record<string, { count: number; read: number; failed: boolean }>;
}

/** The profile fields every adapter's query builder reads. */
export interface QueryTerms {
  keywords: string[];
  synonyms?: string[];
  genes: string[];
  organisms?: string[];
  diseases: string[];
}

/**
 * Log why a source returned nothing usable. Adapters return null on failure
 * so one bad source never sinks a run; this keeps the reason in the logs.
 */
export function logSourceFailure(source: string, reason: unknown): void {
  const message = reason instanceof Error ? reason.message : String(reason);
  console.warn(`[paperpuffin:source] ${source} failed: ${message}`);
}

/**
 * fetch() bounded by both a per-call timeout and the shared deadline.
 * Throws when the budget is exhausted or the request aborts.
 */
/** Sent with every source request. */
export const USER_AGENT = "PaperPuffin/1.0 (+https://www.paperpuffin.app)";

export async function fetchWithDeadline(
  url: string,
  deadline: number,
  perCallTimeoutMs = 10000,
): Promise<Response> {
  const remaining = deadline - Date.now();
  if (remaining < MIN_USEFUL_MS) {
    throw new Error("ingestion: time budget exhausted");
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.min(perCallTimeoutMs, remaining),
  );
  try {
    // Some sources (Zenodo) refuse requests without an identifying agent.
    return await fetch(url, { signal: controller.signal, cache: "no-store", headers: { "User-Agent": USER_AGENT } });
  } finally {
    clearTimeout(timer);
  }
}

/** Collapse runs of whitespace (including newlines) into single spaces. */
export function collapseWhitespace(text: string | undefined | null): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/** A ~220-character teaser with an ellipsis, or the fallback when empty. */
export function teaser(text: string, fallback: string, max = 220): string {
  if (!text) return fallback;
  if (text.length <= max) return text;
  return `${text.slice(0, max).trim()}…`;
}

/**
 * Run one search per angle (with limited concurrency), and merge the
 * results: each record once, remembering every angle that returned it.
 * Returns null only when every angle failed.
 */
export async function runAngles<A extends { id: string }>(
  source: string,
  angles: A[],
  search: (angle: A) => Promise<{ publications: Publication[]; count: number }>,
  concurrency = 3,
): Promise<AngleSourceResult | null> {
  const perAngle: AngleSourceResult["perAngle"] = {};
  const results: ({ publications: Publication[]; count: number } | null)[] = new Array(angles.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, angles.length) }, async () => {
      while (next < angles.length) {
        const i = next++;
        try {
          results[i] = await search(angles[i]);
          perAngle[angles[i].id] = { count: results[i]!.count, read: results[i]!.publications.length, failed: false };
        } catch (error) {
          logSourceFailure(`${source}:${angles[i].id}`, error);
          perAngle[angles[i].id] = { count: 0, read: 0, failed: true };
        }
      }
    }),
  );
  if (angles.length && results.every((r) => r === null)) return null;
  const byId = new Map<string, Publication>();
  const angleIds = new Map<string, string[]>();
  results.forEach((r, i) => {
    for (const p of r?.publications ?? []) {
      if (!byId.has(p.id)) byId.set(p.id, p);
      angleIds.set(p.id, [...(angleIds.get(p.id) ?? []), angles[i].id]);
    }
  });
  const complete = Object.values(perAngle).every((a) => !a.failed && a.count <= a.read);
  return {
    publications: [...byId.values()],
    scanned: Object.values(perAngle).reduce((n, a) => n + a.count, 0),
    complete,
    angleIds,
    perAngle,
    note: complete ? undefined : "Some searches matched more records than were read, or failed; the newest were read.",
  };
}
