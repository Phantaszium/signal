/**
 * How active a topic has recently been, from its first 90-day look-back.
 *
 * Honest by construction:
 *   - it reports what happened (records returned, quickly screened, fully
 *     read, relevant), never a forecast;
 *   - it does not extrapolate: the records PaperPuffin read were the
 *     best-ranked, not a random sample, so their relevance rate says nothing
 *     about the rest. The relevant count is a lower bound and is worded so;
 *   - it says how much was left unread, and whether any source failed.
 */

import type { RunRecord, TopicCheck } from "@/lib/monitoring/types";

export interface ActivityEstimate {
  state: "pending" | "ready" | "failed";
  from: string;
  to: string;
  days: number;
  /** Records the searches returned (before ranking and duplicate removal). */
  returned: number;
  /** Records that passed ranking as candidates. */
  candidates: number;
  /** Candidates given a quick first read by the cheap screen. */
  screened: number;
  /** Candidates fully assessed. */
  assessed: number;
  /** Ranked candidates never read, over the look-back's budget. */
  unread: number;
  relevant: number;
  highlyRelevant: number;
  /** Some source could not be searched, so even the counts above are partial. */
  incomplete: boolean;
  pace: "active" | "focused" | "specialised";
  suggestBroaden: boolean;
  /** Plain sentences for the student. */
  headline: string;
  coverage: string;
  outlook: string;
}

const DAY = 86_400_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export interface LookbackBatch {
  run: Pick<RunRecord, "status">;
  check: TopicCheck;
}

/**
 * The newest run that holds this topic's first look-back, and the run that
 * holds its batched part, if any (diagnostics.deferredFrom).
 */
export function backfillCheck(
  topicId: string,
  runsNewestFirst: RunRecord[],
): { run: RunRecord; check: TopicCheck; batch?: LookbackBatch } | null {
  for (const run of runsNewestFirst) {
    const check = run.diagnostics.topics.find((c) => c.topicId === topicId && c.backfill);
    if (!check) continue;
    const batchRun = runsNewestFirst.find((r) => r.diagnostics.deferredFrom === run.id);
    const batchCheck = batchRun?.diagnostics.topics.find((c) => c.topicId === topicId);
    return { run, check, ...(batchRun && batchCheck ? { batch: { run: batchRun, check: batchCheck } } : {}) };
  }
  return null;
}

export function activityEstimate(check: TopicCheck, run: Pick<RunRecord, "status">, batch?: LookbackBatch): ActivityEstimate {
  const days = Math.round((Date.parse(check.window.to) - Date.parse(check.window.from)) / DAY);
  // The batched part of the look-back counts once it has been collected.
  const batchDone = batch?.run.status === "complete" ? batch.check : null;
  const batchWaiting = batch && (batch.run.status === "running" || batch.run.status === "evaluating") ? (check.batched ?? batch.check.queued) : 0;
  const batchFailed = batch?.run.status === "failed" ? (check.batched ?? batch.check.queued) : 0;
  const finalFailures = (check.finalFailures ?? 0) + (batchDone?.finalFailures ?? 0);
  const retrying = (check.failedAssessments ?? 0) + (batchDone?.failedAssessments ?? 0);
  const screened = check.triaged ?? 0;
  const assessed = (check.assessed ?? 0) + (batchDone?.assessed ?? 0);
  const relevant = (check.developments ?? 0) + (batchDone?.developments ?? 0);
  const highlyRelevant = (check.highlyRelevant ?? 0) + (batchDone?.highlyRelevant ?? 0);
  const unread = check.deferred ?? 0;
  const incomplete = Object.values(check.sources).some((s) => s?.status === "failed");
  const state = run.status === "running" || run.status === "evaluating" ? "pending" : run.status === "failed" ? "failed" : "ready";
  const pace = relevant >= 6 ? "active" : relevant >= 1 ? "focused" : "specialised";
  const suggestBroaden = state === "ready" && relevant === 0 && check.matched < 10;
  const period = `${day(check.window.from)} – ${day(check.window.to)}`;

  const headline =
    state === "pending"
      ? `Reading the past ${days} days of research for this topic`
      : state === "failed"
        ? "The first look-back could not finish"
        : relevant
          ? `At least ${plural(relevant, "relevant paper")} in the past ${days} days${highlyRelevant ? `, ${highlyRelevant} highly relevant` : ""}`
          : `No relevant papers found in the past ${days} days`;

  const read =
    screened > assessed
      ? `gave ${plural(screened, "candidate")} a quick first read and fully assessed ${plural(assessed, "paper")}`
      : `fully assessed ${plural(assessed, "paper")}`;
  const coverage =
    state === "pending"
      ? "This takes a few minutes. You can leave this page; results appear here when it finishes."
      : state === "failed"
        ? "It will run again with the next daily check. This is not the same as finding nothing."
        : `${period}: the searches returned ${plural(check.fetched, "record")}. PaperPuffin ranked ${plural(
            check.matched,
            "candidate",
          )} by how closely they match your project, ${read}${
            unread
              ? `. ${plural(unread, "lower-ranked candidate")} ${unread === 1 ? "was" : "were"} not read, so there may be more relevant work than this`
              : ""
          }.${
            batchWaiting
              ? ` ${plural(batchWaiting, "more candidate is", "more candidates are")} being read now; ${batchWaiting === 1 ? "it appears" : "they appear"} here after the next daily processing, usually within a day.`
              : ""
          }${
            batchFailed
              ? ` ${plural(batchFailed, "more candidate")} could not be read in this look-back and will be retried in a later check.`
              : ""
          }${
            retrying ? ` ${plural(retrying, "candidate")} could not be assessed for a technical reason and will be retried.` : ""
          }${
            finalFailures
              ? ` ${plural(finalFailures, "candidate was", "candidates were")} not assessed (declined by the AI service's safety checks, or unreadable) and will not be retried automatically.`
              : ""
          }${incomplete ? " Some sources could not be searched, so this is a partial picture." : ""}`;

  const outlook =
    state !== "ready"
      ? ""
      : pace === "active"
        ? "An active area. Expect regular briefings, sent when a few useful papers have built up."
        : pace === "focused"
          ? "A focused topic. Expect some quiet weeks; PaperPuffin checks every day and writes when there is something worth your time. Past activity is a guide, not a promise."
          : `A specialised or slow-moving topic: none of the papers PaperPuffin read was relevant enough to recommend. That is common for a narrow question, and PaperPuffin keeps checking every day.${
              suggestBroaden ? " If you expected more, broadening the topic (a synonym or a wider phrase) may help; it is your choice." : ""
            }`;

  return {
    state,
    from: check.window.from,
    to: check.window.to,
    days,
    returned: check.fetched,
    candidates: check.matched,
    screened,
    assessed,
    unread,
    relevant,
    highlyRelevant,
    incomplete,
    pace,
    suggestBroaden,
    headline,
    coverage,
    outlook,
  };
}
