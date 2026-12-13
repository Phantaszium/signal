/**
 * Digest scheduling and selection. A digest is assembled from developments
 * PaperPuffin has already found and assessed in the period: nothing in it is
 * generated for the digest, and nothing below a topic's relevance threshold
 * is ever added to fill it.
 */

import { isDevelopment, isHighPriority, significanceOf } from "@/lib/developments";
import { freshness } from "@/lib/discovery/novelty";
import { rankEvaluated } from "@/lib/ranking/scoring";
import type {
  DigestFrequency,
  EvaluatedItem,
  MonitoringTopic,
  PreferenceWeights,
  ScoredPublication,
  Significance,
} from "@/lib/types";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const PERIOD_MS: Partial<Record<DigestFrequency, number>> = {
  daily: DAY,
  weekly: 7 * DAY,
  monthly: 30 * DAY,
};

/** Listed in this order in Settings and onboarding. */
export const FREQUENCY_LABEL: Record<DigestFrequency, { label: string; detail: string }> = {
  smart: {
    label: "When there's something worth reading",
    detail:
      "Recommended. PaperPuffin checks every day and emails you once a few useful papers have built up, or sooner for one you should read first. Never an empty email.",
  },
  weekly: { label: "Weekly briefing", detail: "Once a week, on a fixed schedule, including a short note in quiet weeks." },
  daily: { label: "Daily briefing", detail: "Each morning, only when there is something new." },
  monthly: { label: "Monthly briefing", detail: "Once a month." },
  important_only: {
    label: "Only papers worth reading first",
    detail: "No regular briefing. An email only when PaperPuffin finds a paper you should read first.",
  },
  off: { label: "No email", detail: "Read your briefings in the app." },
};

/** Cron runs are not exactly 24h apart, so a period counts as elapsed a little early. */
const SLACK_MS = 2 * HOUR;

export function digestDue(frequency: DigestFrequency, lastDigestAt: string | null, now: number): boolean {
  const period = PERIOD_MS[frequency];
  if (!period) return false;
  if (!lastDigestAt) return true;
  return now - Date.parse(lastDigestAt) >= period - SLACK_MS;
}

/** The period a digest covers: since the last one, but never more than two periods back. */
export function digestWindow(
  frequency: DigestFrequency,
  lastDigestAt: string | null,
  now: number,
): { start: number; end: number } {
  const period = PERIOD_MS[frequency] ?? DAY;
  const earliest = now - 2 * period;
  const start = lastDigestAt ? Math.max(Date.parse(lastDigestAt), earliest) : now - period;
  return { start, end: now };
}

export interface DigestEntry {
  item: ScoredPublication;
  topicId: string;
  significance: Significance;
  highPriority: boolean;
  /** When PaperPuffin assessed it. */
  evaluatedAt: string;
}

/**
 * The developments a digest includes: assessed in the window, above their
 * topic's threshold, genuinely new or newly updated, not dismissed. High
 * priority first, then by score.
 */
export function selectDigestEntries(
  items: EvaluatedItem[],
  topics: MonitoringTopic[],
  weights: PreferenceWeights,
  dismissed: ReadonlySet<string>,
  window: { start: number; end: number },
): DigestEntry[] {
  const byId = new Map(topics.map((t) => [t.id, t]));
  return items
    .filter((i) => {
      const at = Date.parse(i.evaluatedAt);
      const topic = i.topicId ? byId.get(i.topicId) : undefined;
      return (
        topic &&
        at >= window.start &&
        at < window.end &&
        !dismissed.has(i.publication.id) &&
        isDevelopment(i.assessment, topic.sensitivity) &&
        // A briefing reports new developments: older work found later (a
        // topic's first look-back) is shown as existing literature instead.
        freshness(i.publication, i.evaluatedAt) !== "earlier"
      );
    })
    .map((i) => toEntry(i, byId.get(i.topicId!)!, weights))
    .sort(byEntryPriority);
}

function toEntry(i: EvaluatedItem, topic: MonitoringTopic, weights: PreferenceWeights): DigestEntry {
  return {
    item: rankEvaluated(i, weights),
    topicId: topic.id,
    significance: significanceOf(i.assessment).level,
    highPriority: isHighPriority(i.assessment, topic.sensitivity),
    evaluatedAt: i.evaluatedAt,
  };
}

const byEntryPriority = (a: DigestEntry, b: DigestEntry) =>
  Number(b.highPriority) - Number(a.highPriority) || b.item.signalScore - a.item.signalScore;

/**
 * Relevant earlier work (published well before PaperPuffin found it) not yet
 * shown in a briefing: the "Worth discovering" section. Best first.
 */
export function selectEarlierEntries(
  items: EvaluatedItem[],
  topics: MonitoringTopic[],
  weights: PreferenceWeights,
  excluded: ReadonlySet<string>,
): DigestEntry[] {
  const byId = new Map(topics.map((t) => [t.id, t]));
  return items
    .filter((i) => {
      const topic = i.topicId ? byId.get(i.topicId) : undefined;
      return (
        topic &&
        !excluded.has(i.publication.id) &&
        isDevelopment(i.assessment, topic.sensitivity) &&
        freshness(i.publication, i.evaluatedAt) === "earlier"
      );
    })
    .map((i) => toEntry(i, byId.get(i.topicId!)!, weights))
    .sort(byEntryPriority);
}

// --------------------------------------------------- content-triggered

const envNumber = (name: string, fallback: number) => Number(process.env[name]) || fallback;

/**
 * When a content-triggered ("smart") briefing goes out. Tune from real usage
 * with the SIGNAL_SMART_* variables.
 */
export const SMART_RULES = {
  /** A finding worth reading first triggers a briefing on its own... */
  highPriorityTrigger: envNumber("SIGNAL_SMART_HIGH_PRIORITY", 1),
  /** ...but not within this many hours of the previous briefing. */
  minGapHoursHigh: envNumber("SIGNAL_SMART_MIN_GAP_HIGH_HOURS", 20),
  /** Ordinary useful findings are batched until there are this many... */
  usefulTrigger: envNumber("SIGNAL_SMART_USEFUL", 3),
  /** ...and at least this long since the previous briefing. */
  minGapHoursRegular: envNumber("SIGNAL_SMART_MIN_GAP_HOURS", 72),
  /** A lone useful finding is not held longer than this. */
  maxWaitDays: envNumber("SIGNAL_SMART_MAX_WAIT_DAYS", 14),
  /** After this long with nothing sent, a short "still watching" note. */
  quietStatusDays: envNumber("SIGNAL_SMART_STATUS_DAYS", 30),
  /** Findings per briefing; the rest wait for the next one. */
  maxEntries: 8,
  /** Earlier work added under "Worth discovering", only to a briefing that is going out anyway. */
  maxDiscover: 2,
} as const;

export type SmartDecision =
  | { kind: "briefing"; entries: DigestEntry[]; discover: DigestEntry[]; reason: "high_priority" | "accumulated" | "waited" }
  | { kind: "status" }
  | { kind: "wait" };

/**
 * Decide whether to send a content-triggered briefing now. `unsent` are new
 * or updated developments never included in a briefing; `earlier` is
 * unsent earlier work. Never returns an empty briefing.
 */
export function smartDecision(input: {
  unsent: DigestEntry[];
  earlier: DigestEntry[];
  lastDigestAt: string | null;
  lastStatusAt: string | null;
  accountCreatedAt: string;
  quietUpdates: boolean;
  now: number;
  rules?: typeof SMART_RULES;
}): SmartDecision {
  const r = input.rules ?? SMART_RULES;
  const sinceLast = input.lastDigestAt ? input.now - Date.parse(input.lastDigestAt) : Infinity;
  const unsent = [...input.unsent].sort(byEntryPriority);
  const briefing = (reason: Extract<SmartDecision, { kind: "briefing" }>["reason"]): SmartDecision => ({
    kind: "briefing",
    entries: unsent.slice(0, r.maxEntries),
    discover: input.earlier.slice(0, r.maxDiscover),
    reason,
  });

  if (unsent.filter((e) => e.highPriority).length >= r.highPriorityTrigger && sinceLast >= r.minGapHoursHigh * HOUR) {
    return briefing("high_priority");
  }
  if (unsent.length >= r.usefulTrigger && sinceLast >= r.minGapHoursRegular * HOUR) return briefing("accumulated");
  const oldest = Math.min(...unsent.map((e) => Date.parse(e.evaluatedAt)));
  if (unsent.length && input.now - oldest >= r.maxWaitDays * DAY && sinceLast >= r.minGapHoursRegular * HOUR) {
    return briefing("waited");
  }

  if (input.quietUpdates) {
    const lastContact = Math.max(
      Date.parse(input.accountCreatedAt),
      input.lastDigestAt ? Date.parse(input.lastDigestAt) : 0,
      input.lastStatusAt ? Date.parse(input.lastStatusAt) : 0,
    );
    if (input.now - lastContact >= r.quietStatusDays * DAY) return { kind: "status" };
  }
  return { kind: "wait" };
}
