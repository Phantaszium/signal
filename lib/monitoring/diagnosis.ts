/**
 * Turn a run's per-topic diagnostics into the plain statement shown in
 * Monitoring status. The order of checks matters: a failed source is
 * reported before anything else, so a topic is never described as quiet
 * when part of it could not be checked.
 */

import { AI_FAILURE_COPY, type AiErrorKind } from "@/lib/ai/failures";
import type { RunStatus, SourceCheck, TopicCheck } from "@/lib/monitoring/types";
import type { SourceKey } from "@/lib/types";

export const SOURCE_LABEL: Record<SourceKey, string> = {
  pubmed: "PubMed",
  clinicaltrials: "ClinicalTrials.gov",
  biorxiv: "bioRxiv",
  medrxiv: "medRxiv",
  europepmc: "Europe PMC preprints",
  zenodo: "Zenodo datasets and software",
  regulatory: "FDA and EMA announcements",
};

export type TopicState =
  /** The run is still assessing candidates. */
  | "pending"
  /** At least one development was found. */
  | "developments"
  /** Every source was checked and nothing qualified. */
  | "quiet"
  /** Some sources could not be checked; what was checked is reported. */
  | "incomplete"
  /** No source could be checked. */
  | "failed";

export interface TopicDiagnosis {
  state: TopicState;
  headline: string;
  /** Why: the funnel step where records stopped, in a sentence. */
  detail: string | null;
  failedSources: string[];
  partialSources: string[];
  /** For a quiet topic, the change to its terms most likely to help. */
  fix?: TermFix;
}

/**
 * "narrow": the terms matched hundreds of records and none was relevant, so
 * some terms are too general. "broaden": the terms found nothing at all.
 */
export type TermFix = "narrow" | "broaden" | null;

/** Hundreds of term matches and nothing relevant: the terms are doing the damage, not the field being quiet. */
export function looksTooBroad(check: TopicCheck): boolean {
  if ((check.developments ?? 0) > 0 || check.matched < 100 || (check.assessed ?? 0) < 10) return false;
  // When the AI says what it rejected, require that most of it was keyword overlap.
  const r = check.rejected;
  if (!r || !Object.keys(r).length) return true;
  const total = Object.values(r).reduce((n: number, x) => n + (x ?? 0), 0);
  return ((r.superficial ?? 0) + (r.unrelated ?? 0)) / total >= 0.5;
}

export function termFix(check: TopicCheck): TermFix {
  if (promisingUnassessed(check)) return null;
  if (looksTooBroad(check)) return "narrow";
  if (check.matched === 0) return "broaden";
  return null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function sourcesWith(check: TopicCheck, status: SourceCheck["status"]): string[] {
  return (Object.entries(check.sources) as [SourceKey, SourceCheck][])
    .filter(([, s]) => s.status === status)
    .map(([key]) => SOURCE_LABEL[key]);
}

/** Score at which an unassessed candidate looks promising enough to mention. */
const PROMISING_SCORE = 50;

/** Candidates that ranked well but were over the run's limit: the topic is not fully judged yet. */
export function promisingUnassessed(check: TopicCheck): number {
  // Runs before hybrid discovery did not carry leftovers forward or record their scores.
  return check.deferred > 0 && check.bestDeferredScore !== undefined && check.bestDeferredScore >= PROMISING_SCORE
    ? check.deferred
    : 0;
}

const KIND_PHRASE: Record<string, string> = {
  superficial: "shared terms but not substance",
  unrelated: "unrelated",
  adjacent: "only background",
  declined: "declined by the AI service's safety checks",
};

/** "Of 12 assessed: 7 shared terms but not substance, 3 only background." */
function rejectionSummary(check: TopicCheck): string {
  const r = check.rejected ?? {};
  const parts = Object.entries(r)
    .filter(([k, n]) => n && KIND_PHRASE[k])
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([k, n]) => `${n} ${KIND_PHRASE[k]}`);
  return parts.length ? ` Of those: ${parts.join(", ")}.` : "";
}

/** " (5 shared terms only, 2 unrelated)", from the cheap screen's verdicts. */
function screenSummary(check: TopicCheck): string {
  const parts = Object.entries(check.screenedKinds ?? {})
    .filter(([k, n]) => n && KIND_PHRASE[k])
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([k, n]) => `${n} ${KIND_PHRASE[k]}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Where records stopped in the funnel, for a topic with no developments. */
function quietReason(check: TopicCheck): string {
  const window = `${check.window.from} and ${check.window.to}`;
  if (check.matched === 0 && check.fetched === 0) {
    return `The sources returned no records containing this topic's terms between ${window}. The topic may be unusually narrow: a broader term or synonym would help.`;
  }
  if (check.matched === 0) {
    return `${plural(check.fetched, "record")} came back from the searches, but none was close enough to the topic to assess${
      check.excluded ? ` (${plural(check.excluded, "was", "were")} excluded by your exclusion terms)` : ""
    }.`;
  }
  const screenedOut = check.screenedOut ?? 0;
  if (check.queued === 0 && check.deferred === 0 && screenedOut === 0) {
    return `${plural(check.matched, "matching record")} found, all already assessed in earlier checks. No genuinely new work has appeared since.`;
  }
  const assessed = check.assessed ?? 0;
  const waiting = promisingUnassessed(check);
  const over = check.deferred && !waiting
    ? ` ${plural(check.deferred, "lower-ranked match", "lower-ranked matches")} ${check.deferred === 1 ? "was" : "were"} over this check's assessment limit.`
    : "";
  // The cheap screen's verdicts, said plainly: these were looked at, briefly.
  const screened = screenedOut
    ? ` ${plural(screenedOut, "other candidate")} ${screenedOut === 1 ? "was" : "were"} ruled out by a quick first read${screenSummary(check)}.`
    : "";
  if (assessed === 0 && !screenedOut) return "No candidate could be assessed yet.";
  const base =
    assessed === 0
      ? `${plural(check.triaged ?? screenedOut, "candidate")} got a quick first read; none looked close enough for a full assessment${screenSummary(check)}.${over}`
      : `${plural(assessed, "candidate")} assessed; none was relevant enough to recommend.${rejectionSummary(check)}${screened}${over}`;
  if (waiting) {
    // Never call a topic empty while promising candidates are still unread.
    return `${base} ${plural(waiting, "more candidate")} ranked well but ${waiting === 1 ? "was" : "were"} over this check's limit; ${
      waiting === 1 ? "it is" : "they are"
    } carried to the next check, so this topic is not fully judged yet.`;
  }
  if (looksTooBroad(check)) {
    return `${base} ${plural(check.matched, "record")} matched this topic's terms, which usually means some terms are too general. Remove the broadest ones or switch the topic to Strict.`;
  }
  return base;
}

export function diagnoseTopic(check: TopicCheck, runStatus: RunStatus): TopicDiagnosis {
  const failedSources = sourcesWith(check, "failed");
  const partialSources = sourcesWith(check, "partial");
  const total = Object.keys(check.sources).length;
  const base = { failedSources, partialSources };

  if (total > 0 && failedSources.length === total) {
    return {
      ...base,
      state: "failed",
      headline: "Could not be checked",
      detail: `${failedSources.join(", ")} could not be reached. This is not the same as finding nothing.`,
    };
  }

  // When only the daily bioRxiv/medRxiv feeds failed, the topic search on
  // Europe PMC still covered those servers' older preprints.
  const feedsOnly =
    failedSources.length > 0 &&
    Object.values(check.sources).every((s) => s.status !== "failed" || s.shared) &&
    check.sources.europepmc?.status !== undefined &&
    check.sources.europepmc.status !== "failed";
  const incompleteNote = failedSources.length
    ? `${failedSources.join(", ")} could not be reached, so this check is incomplete.${
        feedsOnly
          ? " Preprints from those servers more than a few days old were still searched through Europe PMC."
          : ""
      }`
    : null;

  if (runStatus === "failed") {
    return {
      ...base,
      state: "failed",
      headline: "Check failed",
      detail: "The check stopped before it finished, so this topic was not fully checked. This is not the same as finding nothing.",
    };
  }

  // A run still assessing other topics' candidates has nothing left to do
  // for a topic with none queued: its result is already final.
  if (runStatus === "running" || (runStatus === "evaluating" && check.queued > 0)) {
    return {
      ...base,
      state: "pending",
      headline: check.queued
        ? `Assessing ${plural(check.queued, "candidate")}`
        : "Checking sources",
      detail: incompleteNote,
    };
  }

  // Candidates the AI could not assess were not checked either: they are
  // retried, but until then the topic is not fully checked.
  const failedAssessments = check.failedAssessments ?? 0;
  const topFailure = Object.entries(check.failedKinds ?? {}).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0]?.[0];
  const assessmentNote = failedAssessments
    ? `${plural(failedAssessments, "candidate")} could not be assessed and will be retried in the next check.${
        topFailure && topFailure in AI_FAILURE_COPY ? ` ${AI_FAILURE_COPY[topFailure as AiErrorKind]}` : ""
      }`
    : null;
  // Final failures are said plainly, never folded into "nothing relevant".
  const finalFailures = check.finalFailures ?? 0;
  const declined = check.failedKinds?.declined ?? 0;
  const finalNote = finalFailures
    ? declined === finalFailures
      ? `${plural(declined, "candidate was", "candidates were")} declined by the AI service's safety checks and not assessed; PaperPuffin does not send declined records to another model.`
      : `${plural(finalFailures, "candidate")} could not be assessed${declined ? ` (${declined} declined by the AI service's safety checks)` : ""} and will not be retried automatically.`
    : null;
  const notes = [incompleteNote, assessmentNote, finalNote].filter(Boolean).join(" ") || null;
  const incomplete = failedSources.length > 0 || failedAssessments > 0;

  const developments = check.developments ?? 0;
  if (developments > 0) {
    const high = check.highPriority ?? 0;
    return {
      ...base,
      state: incomplete ? "incomplete" : "developments",
      headline: `${plural(developments, "new recommended paper")}${high ? `, ${high} worth reading first` : ""}`,
      detail: notes,
    };
  }

  if (incomplete) {
    return {
      ...base,
      state: "incomplete",
      headline: "Partly checked",
      detail: `${notes} ${quietReason(check)}`,
    };
  }

  return {
    ...base,
    state: "quiet",
    headline: "No new papers worth recommending",
    detail: quietReason(check),
    fix: termFix(check),
  };
}
