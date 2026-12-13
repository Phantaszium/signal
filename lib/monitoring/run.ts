import "server-only";

import { randomUUID } from "node:crypto";
import { collectBatch, submitBatch, type BatchRequest } from "@/lib/ai/batch";
import { evaluateNow, mapWithConcurrency, type EvaluationOutcome } from "@/lib/ai/evaluate";
import {
  AI_FAILURE_COPY,
  averageCost,
  BLOCKING_KINDS,
  BUDGET,
  aiFailureKind,
  recordUsage,
  releaseRunReservations,
  reserveBudget,
  type AiErrorKind,
} from "@/lib/ai/usage";
import { track } from "@/lib/analytics";
import { env } from "@/lib/env";
import {
  claimDigestPeriod,
  claimOnDemandSlot,
  claimStatusNote,
  getAccount,
  listApprovedAccounts,
  releaseDigestPeriod,
  type Account,
} from "@/lib/db/accounts";
import { createDigest, markDigestEmailed, sentPublicationIds, type DigestSummary } from "@/lib/db/digests";
import {
  assessedKeys,
  claimAlerts,
  getItemState,
  insertPendingEvaluations,
  pendingEvaluations,
  publicationsByIds,
  recentItems,
  releaseAlerts,
  runEvaluations,
  saveEvaluation,
  saveScreened,
  upsertPublications,
} from "@/lib/db/evaluations";
import { inScreenAudit, storedTriage, triage, triageEnabled, type TriageVerdict } from "@/lib/ai/triage";
import { TERMINAL_KINDS, TRANSIENT_KINDS } from "@/lib/ai/failures";
import { createRun, getRun, listOpenRuns, recentRuns, updateRun } from "@/lib/db/runs";
import { restrictionActive } from "@/lib/test-restriction";
import { claimInitialCheck, listTopics, markTopicsChecked, saveTopicStrategy, topicsByUser } from "@/lib/db/topics";
import { isDevelopment, isHighPriority } from "@/lib/developments";
import { digestDue, digestWindow, selectDigestEntries, selectEarlierEntries, smartDecision } from "@/lib/digests/plan";
import {
  emailConfigured,
  recentAdminAlert,
  sendAdminAlert,
  sendAlertEmail,
  sendDigestEmail,
  sendStatusEmail,
} from "@/lib/email/digest";
import { angleMatches, deriveStrategy, describeAngle, foldText, strategyIsCurrent } from "@/lib/discovery/angles";
import { rankTopicRecords, runEmbeddings, topicEmbeddings, type StrategyWithEmbeddings } from "@/lib/discovery/rank";
import { generateStrategy } from "@/lib/discovery/strategy";
import { loadPool, POOL_MIN_SCORE, POOL_PER_TOPIC, savePool, type PooledEntry } from "@/lib/db/pool";
import { fetchPreprints, type PreprintServer } from "@/lib/ingestion/biorxiv";
import { searchTrialsAngles } from "@/lib/ingestion/clinicaltrials";
import { searchEuropePmcAngles } from "@/lib/ingestion/europepmc";
import type { AngleSourceResult, SourceResult } from "@/lib/ingestion/http";
import { searchPubMedAngles } from "@/lib/ingestion/pubmed";
import { fetchRegulatory } from "@/lib/ingestion/regulatory";
import { searchZenodoAngles } from "@/lib/ingestion/zenodo";
import { tfidfSimilarities, topicQueryText } from "@/lib/ranking/hybrid";
import { costUsd, ESTIMATE } from "@/lib/monitoring/cost";
import { diagnoseTopic } from "@/lib/monitoring/diagnosis";
import { topicStatus } from "@/lib/monitoring/status";
import { allocateCandidates, BACKFILL_DAYS, daysBefore, LOOKBACK_IMMEDIATE, splitLookback, topicWindow, type Candidate } from "@/lib/monitoring/plan";
import type { AngleCheck, RunDiagnostics, RunMode, RunRecord, SourceCheck, TopicCheck } from "@/lib/monitoring/types";
import type { MonitoringTopic, Publication, SourceKey } from "@/lib/types";

/**
 * Event-driven monitoring.
 *
 *   for each active topic:
 *     search PubMed, ClinicalTrials.gov and Europe PMC preprints with the
 *     topic's terms; read the shared bioRxiv/medRxiv feeds
 *   → deduplicate by id and DOI, skip anything already assessed
 *   → lexical prefilter per topic (sensitivity, exclusions)
 *   → AI assessment of the best candidates, shared fairly across topics
 *   → developments = assessments above the topic's relevance threshold
 *   → alerts for high-priority developments; periodic digests
 *
 * Every step's counts are stored on the run (see monitoring/types.ts), so the
 * app can always say why a topic is quiet, and never calls a topic quiet when
 * one of its sources could not be checked.
 *
 * Scheduled runs submit their assessments as one Message Batch and finish in
 * finalizeRuns(); manual runs ("Check now") assess directly while the user
 * waits.
 */

/**
 * The cheap relevance screen looks at this many times the full-assessment
 * budget, so the budget reaches further down the ranking for little cost.
 */
const SCREEN_FACTOR = Number(process.env.SIGNAL_SCREEN_FACTOR) || 2;
/** Items assessed per user per scheduled run, beyond first look-backs. The main cost lever. */
const SCHEDULED_CANDIDATES = Number(process.env.SIGNAL_NIGHTLY_CANDIDATES) || 25;
/** Smaller, so a manual check finishes in a minute or two. */
const MANUAL_CANDIDATES = Number(process.env.SIGNAL_ON_DEMAND_CANDIDATES) || 12;
/** Extra assessments for each topic on its first, 90-day look-back. */
const BACKFILL_CANDIDATES = Number(process.env.SIGNAL_BACKFILL_CANDIDATES) || 15;
/** Upper bound on one manual run, so it fits inside the function's time limit. */
const MANUAL_MAX = 30;
/** Upper bound on one scheduled run per user, including first look-backs. */
const SCHEDULED_MAX = 100;
/** Batch items that failed for a technical reason, retried directly once per run when finalizing. */
const MAX_BATCH_RETRIES = 20;
/** Minimum gap between manual runs for one user. */
export const MANUAL_COOLDOWN_MS = 15 * 60_000;
/** A manual run still open after this has died with its function. */
const STALE_MANUAL_MS = 10 * 60_000;
/** A scheduled run with no batch after this was never submitted. */
const STALE_UNSUBMITTED_MS = 15 * 60_000;
/** The scheduled sweep stops starting new accounts with less than this left of its 300s. */
const SWEEP_BUDGET_MS = 240_000;
/** Europe PMC indexes preprints a few days late, so its window starts earlier. */
const EPMC_LAG_DAYS = 7;

const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function log(event: string, data: Record<string, unknown>): void {
  console.info(`[paperpuffin:${event}] ${JSON.stringify(data)}`);
}

// ------------------------------------------------------------- retrieval

type SharedKey = PreprintServer | "regulatory";
type SharedFeeds = Partial<Record<SharedKey, SourceResult | null>>;

/**
 * bioRxiv, medRxiv and the FDA/EMA feeds cannot be searched by topic: read
 * them once per run and share them. The regulatory feeds are small, so they
 * are read over the longest window any topic needs.
 */
async function fetchSharedFeeds(
  topicsList: MonitoringTopic[],
  window: { from: string; to: string },
  deadline: number,
): Promise<SharedFeeds> {
  const servers = (["biorxiv", "medrxiv"] as const).filter((s) => topicsList.some((t) => t.sources.includes(s)));
  const wantsRegulatory = topicsList.some((t) => t.sources.includes("regulatory"));
  const [preprints, regulatory] = await Promise.all([
    Promise.all(servers.map((s) => fetchPreprints(s, { ...window, deadline }))),
    wantsRegulatory
      ? fetchRegulatory({ from: daysBefore(window.to, BACKFILL_DAYS), to: window.to, deadline })
      : Promise.resolve(undefined),
  ]);
  return {
    ...Object.fromEntries(servers.map((s, i) => [s, preprints[i]])),
    ...(regulatory !== undefined ? { regulatory } : {}),
  };
}

function sourceCheck(result: SourceResult | null, kept: number, shared = false): SourceCheck {
  if (!result) return { status: "failed", scanned: 0, fetched: 0, matched: 0, ...(shared ? { shared } : {}) };
  return {
    status: result.complete === false ? "partial" : "ok",
    scanned: result.scanned,
    fetched: kept,
    matched: 0,
    ...(shared ? { shared } : {}),
    ...(result.note ? { note: result.note } : {}),
  };
}

interface Gathered {
  /** Candidates for the cheap screen (or, with it off, for assessment), in allocation order. */
  candidates: Candidate[];
  checks: TopicCheck[];
  /** Per topic, ranked candidates over the budget: carried to the next run. */
  leftover: Map<string, Candidate[]>;
  /** How many may go to the full assessment this run. */
  assessCap: number;
}

/** Don't retry AI strategy generation more than daily after a failure. */
const STRATEGY_RETRY_MS = DAY;
/** Retrieval limits per angle: newest records first. */
const LIMITS = {
  backfill: { perAngle: 40, exploratory: 25, pubmedMax: 300, trials: 15, zenodo: 10 },
  monitoring: { perAngle: 25, exploratory: 15, pubmedMax: 200, trials: 10, zenodo: 6 },
} as const;
/** Shared-feed records matching no angle that still get a semantic look, per topic. */
const FEED_SEMANTIC_SHORTLIST = 40;

/**
 * The topic's search strategy: the cached one when it is current, otherwise
 * a fresh one from AI (when there is time) or derived from its terms.
 */
async function ensureStrategy(
  topic: MonitoringTopic,
  context: string,
  deadline: number,
  userId: string,
): Promise<{ strategy: StrategyWithEmbeddings; changed: boolean }> {
  const cached = topic.strategy as StrategyWithEmbeddings | null | undefined;
  if (
    strategyIsCurrent(cached, topic.profile) &&
    (cached.origin === "ai" || Date.now() - Date.parse(cached.generatedAt) < STRATEGY_RETRY_MS)
  ) {
    return { strategy: cached, changed: false };
  }
  const left = deadline - Date.now();
  const strategy =
    left > 40_000
      ? await generateStrategy(topic.profile, { context, timeoutMs: Math.min(25_000, left - 15_000), userId, topicId: topic.id })
      : deriveStrategy(topic.profile);
  return { strategy, changed: true };
}

interface Retrieved {
  pub: Publication;
  source: SourceKey;
  angles: Set<string>;
  /** From a shared feed: not searched with the topic's queries. */
  feed: boolean;
  carried?: PooledEntry;
}

const isoDate = (d: string) => d.slice(0, 10);

/**
 * Retrieve, rank and select a run's candidates for each of a user's topics:
 *
 *   search angles (cached; AI-written) → one search per angle per source
 *   → shared feeds kept when they satisfy an angle or are close semantically
 *   → merge, dedupe by id and DOI; add candidates carried from earlier runs
 *   → hybrid ranking (embeddings + lexical; lexical only if embeddings fail)
 *   → skip anything already assessed
 *   → near-duplicate removal, angle-diverse ordering, exploratory reserve
 *   → round-robin across topics up to the budget; leftovers carried forward
 */
async function gather(
  account: Account,
  activeTopics: MonitoringTopic[],
  shared: SharedFeeds,
  opts: { cap: number; max: number; deadline: number; now: number },
): Promise<Gathered> {
  const [seen, pool] = await Promise.all([assessedKeys(account.id), loadPool(account.id)]);
  const checks: TopicCheck[] = [];
  const context = account.student?.projectDescription ?? "";

  // ---- 1. strategies, then retrieval, topic by topic (NCBI rate limit)
  const perTopicRecords: { topic: MonitoringTopic; strategy: StrategyWithEmbeddings; check: TopicCheck; records: Retrieved[]; changed: boolean }[] = [];
  for (const topic of activeTopics) {
    const { strategy, changed } = await ensureStrategy(topic, context, opts.deadline, account.id);
    const window = topicWindow(topic, opts.now);
    const has = (s: SourceKey) => topic.sources.includes(s);
    const lim = window.backfill ? LIMITS.backfill : LIMITS.monitoring;
    const base = { from: window.from, to: window.to, deadline: opts.deadline };
    const angles = strategy.angles;

    const [pubmed, trials, epmc, zenodo] = await Promise.all([
      has("pubmed")
        ? searchPubMedAngles(angles, { ...base, perAngle: lim.perAngle, exploratoryLimit: lim.exploratory, max: lim.pubmedMax })
        : undefined,
      has("clinicaltrials")
        ? searchTrialsAngles(angles, { ...base, perAngle: lim.trials, exploratoryLimit: lim.trials })
        : undefined,
      has("europepmc") || has("biorxiv") || has("medrxiv")
        ? searchEuropePmcAngles(angles, {
            ...base,
            from: window.backfill ? window.from : daysBefore(window.from, EPMC_LAG_DAYS),
            perAngle: lim.perAngle,
            exploratoryLimit: lim.exploratory,
          })
        : undefined,
      has("zenodo") ? searchZenodoAngles(angles, { ...base, perAngle: lim.zenodo }) : undefined,
    ]);

    const sources: TopicCheck["sources"] = {};
    const angleChecks: AngleCheck[] = angles.map((a) => ({
      id: a.id,
      label: a.label,
      kind: a.kind,
      query: describeAngle(a),
      sources: {},
      matched: 0,
      queued: 0,
    }));
    const records: Retrieved[] = [];
    const byKey = new Map<string, Retrieved>();
    let duplicates = 0;
    const add = (source: SourceKey, pub: Publication, angleIds: string[], feed: boolean) => {
      const doi = pub.doi?.toLowerCase();
      const existing = byKey.get(pub.id) ?? (doi ? byKey.get(`doi:${doi}`) : undefined);
      if (existing) {
        duplicates += 1;
        for (const a of angleIds) existing.angles.add(a);
        return;
      }
      const r: Retrieved = { pub, source, angles: new Set(angleIds), feed };
      records.push(r);
      byKey.set(pub.id, r);
      if (doi) byKey.set(`doi:${doi}`, r);
    };
    const addSearched = (source: SourceKey, result: AngleSourceResult | null | undefined, keep?: (p: Publication) => boolean) => {
      if (result === undefined) return;
      const kept = (result?.publications ?? []).filter((p) => !keep || keep(p));
      sources[source] = sourceCheck(result, kept.length);
      for (const [id, a] of Object.entries(result?.perAngle ?? {})) {
        const ac = angleChecks.find((x) => x.id === id);
        if (ac) ac.sources[source] = a;
      }
      for (const pub of kept) add(source, pub, result?.angleIds.get(pub.id) ?? [], false);
    };
    addSearched("pubmed", pubmed);
    addSearched("clinicaltrials", trials);
    // Europe PMC returns preprints from every server; keep the ones this
    // topic monitors (bioRxiv/medRxiv results need those sources enabled).
    addSearched("europepmc", epmc, (p) => has(p.origin as SourceKey));
    addSearched("zenodo", zenodo);
    for (const key of ["biorxiv", "medrxiv", "regulatory"] as const) {
      // A feed this run chose not to read (the onboarding look-back skips the
      // daily preprint feeds) is not a failure; null means reading it failed.
      if (!has(key) || !(key in shared)) continue;
      const result = shared[key] ?? null;
      const inWindow = (result?.publications ?? []).filter((p) => isoDate(p.publishedAt) >= window.from);
      sources[key] = sourceCheck(result, inWindow.length, true);
      for (const pub of inWindow) add(key, pub, [], true);
    }

    const fetched = records.length + duplicates;
    // Candidates carried from earlier runs, ranked again with today's records.
    const carriedEntries = pool.filter((e) => e.topicId === topic.id && !byKey.has(e.publicationId));
    const carriedPubs = await publicationsByIds(carriedEntries.map((e) => e.publicationId));
    const entryById = new Map(carriedEntries.map((e) => [e.publicationId, e]));
    for (const pub of carriedPubs) {
      const entry = entryById.get(pub.id)!;
      records.push({ pub, source: sourceOfOrigin(pub.origin), angles: new Set(entry.angle ? [entry.angle] : []), feed: false, carried: entry });
    }

    const check: TopicCheck = {
      topicId: topic.id,
      name: topic.profile.program,
      window: { from: window.from, to: window.to },
      backfill: window.backfill,
      sources,
      fetched,
      matched: 0,
      excluded: 0,
      alreadyAssessed: 0,
      queued: 0,
      deferred: 0,
      strategy: strategy.origin,
      angles: angleChecks,
      duplicates,
      belowFloor: 0,
      carriedIn: carriedPubs.length,
    };
    perTopicRecords.push({ topic, strategy, check, records, changed });
  }

  // ---- 2. shortlist shared-feed records, then embed everything once
  for (const t of perTopicRecords) {
    const feed = t.records.filter((r) => r.feed);
    if (!feed.length) continue;
    for (const r of feed) {
      const text = foldText(`${r.pub.title} ${r.pub.abstract}`);
      for (const a of t.strategy.angles) if (angleMatches(text, a)) r.angles.add(a.id);
    }
    // Feed records that match no angle get a semantic look only if they are
    // among the closest by vocabulary; the rest are dropped unranked.
    const unmatched = feed.filter((r) => r.angles.size === 0);
    const sims = tfidfSimilarities(
      topicQueryText(t.topic.profile),
      unmatched.map((r) => `${r.pub.title} ${r.pub.abstract}`),
    );
    const shortlist = new Set(
      unmatched
        .map((r, i) => ({ r, s: sims[i] }))
        .filter((x) => x.s > 0.04)
        .sort((a, b) => b.s - a.s)
        .slice(0, FEED_SEMANTIC_SHORTLIST)
        .map((x) => x.r),
    );
    const dropped = unmatched.filter((r) => !shortlist.has(r));
    t.check.belowFloor! += dropped.length;
    t.records = t.records.filter((r) => !(r.feed && r.angles.size === 0 && !shortlist.has(r)));
  }
  const allPubs = [...new Map(perTopicRecords.flatMap((t) => t.records.map((r) => [r.pub.id, r.pub]))).values()];
  const vectors = await runEmbeddings(allPubs, opts.deadline);

  // ---- 3. rank per topic; keep what is new to this user
  const perTopic = new Map<string, Candidate[]>();
  for (const t of perTopicRecords) {
    const { topic, strategy, check } = t;
    const { embeddings, computed } = await topicEmbeddings(topic, strategy, opts.deadline);
    if (t.changed || computed) {
      await saveTopicStrategy(topic.id, embeddings ? { ...strategy, embeddings } : strategy).catch((e) =>
        console.warn(`[paperpuffin:strategy] save failed for ${topic.id}`, e),
      );
    }
    const ranked = rankTopicRecords(
      { topic, strategy, embeddings, records: t.records.map((r) => ({ pub: r.pub, angles: [...r.angles] })) },
      embeddings ? vectors : null,
    );
    check.ranking = embeddings && vectors?.size ? "embedding" : "lexical";
    const fresh: Candidate[] = [];
    for (const r of t.records) {
      const h = ranked.get(r.pub.id)!;
      if (h.excludedBy) {
        check.excluded += 1;
        continue;
      }
      if (!h.passes) {
        check.belowFloor! += 1;
        continue;
      }
      if (!r.carried) {
        check.matched += 1;
        if (check.sources[r.source]) check.sources[r.source]!.matched += 1;
      }
      for (const a of h.angles) {
        const ac = check.angles!.find((x) => x.id === a);
        if (ac) ac.matched += 1;
      }
      const doi = r.pub.doi?.toLowerCase();
      const prior = seen.ids.get(r.pub.id) ?? (doi ? seen.dois.get(doi) : undefined);
      // A new topic's first look-back re-assesses records that were judged
      // only against other topics, before this one existed; otherwise it
      // would inherit their verdicts and could look falsely quiet.
      const reassess =
        check.backfill &&
        prior?.publicationId === r.pub.id &&
        prior.status === "done" &&
        prior.topicId !== topic.id &&
        Date.parse(prior.createdAt) < Date.parse(topic.createdAt);
      if (prior && !reassess) {
        if (!r.carried) check.alreadyAssessed += 1;
        continue;
      }
      fresh.push({
        publication: r.pub,
        prefilter: h.score,
        topicId: topic.id,
        angle: h.primaryAngle,
        exploratory: h.exploratory,
        carried: Boolean(r.carried),
        firstSeenAt: r.carried?.firstSeenAt,
        discovery: check.backfill && !r.carried ? "initial" : "monitoring",
        profileHash: strategy.profileHash,
        ...(reassess ? { reassess } : {}),
      });
    }
    perTopic.set(topic.id, fresh);
    checks.push(check);
  }

  // ---- 4. allocate the run's budget
  const backfills = checks.filter((c) => c.backfill).length;
  const assessCap = Math.min(opts.max, opts.cap + backfills * BACKFILL_CANDIDATES);
  // With the cheap screen on, allocate a larger list for it to screen.
  const { chosen, deferred, leftover, duplicates } = allocateCandidates(
    perTopic,
    triageEnabled() ? assessCap * SCREEN_FACTOR : assessCap,
  );
  for (const check of checks) {
    const mine = chosen.filter((c) => c.topicId === check.topicId);
    check.queued = mine.length;
    check.queuedIds = mine.map((c) => c.publication.id);
    check.deferred = deferred.get(check.topicId) ?? 0;
    check.duplicates = (check.duplicates ?? 0) + (duplicates.get(check.topicId) ?? 0);
    check.bestDeferredScore = Math.max(0, ...(leftover.get(check.topicId) ?? []).map((c) => c.prefilter));
    for (const c of mine) {
      const ac = check.angles?.find((a) => a.id === c.angle);
      if (ac) ac.queued += 1;
    }
  }

  return { candidates: chosen, checks, leftover, assessCap };
}

/**
 * Carry promising leftovers to the next run: candidates over the screening
 * budget, plus candidates the screen passed that did not fit the assessment
 * budget. Replaces the user's pool.
 */
async function carryForward(userId: string, checks: TopicCheck[], leftover: Map<string, Candidate[]>, now: number): Promise<void> {
  const toPool = new Map(
    [...leftover].map(([id, list]) => [
      id,
      [...list].sort((a, b) => b.prefilter - a.prefilter).filter((c) => c.prefilter >= POOL_MIN_SCORE).slice(0, POOL_PER_TOPIC),
    ]),
  );
  try {
    await upsertPublications([...toPool.values()].flat().map((c) => c.publication));
    const carried = await savePool(userId, toPool, now);
    for (const check of checks) check.carriedOut = carried ? (toPool.get(check.topicId)?.length ?? 0) : 0;
  } catch (error) {
    console.warn(`[paperpuffin:pool] could not carry leftovers for ${userId}`, error);
  }
}

interface Screened {
  /** Candidates for the full assessment, within its budget. */
  toAssess: Candidate[];
  /** Set when the AI service refused all work; nothing more should be sent. */
  blocked: AiErrorKind | null;
}

/**
 * Stage 3: the cheap relevance screen, over a candidate list about twice the
 * size of the assessment budget. Screened-out records are stored with their
 * verdict; passing records beyond the budget go back into `leftover`. Order
 * is kept, so the round-robin fairness of the allocation carries through.
 */
async function screenCandidates(
  account: Account,
  topicsList: MonitoringTopic[],
  candidates: Candidate[],
  checks: TopicCheck[],
  leftover: Map<string, Candidate[]>,
  opts: { assessCap: number; runId: string; workflow: "monitoring" | "onboarding" },
): Promise<Screened> {
  const byTopic = new Map(checks.map((c) => [c.topicId, c]));
  if (!triageEnabled() || !candidates.length) {
    const toAssess = candidates.slice(0, opts.assessCap);
    for (const c of candidates.slice(opts.assessCap)) leftover.set(c.topicId, [...(leftover.get(c.topicId) ?? []), c]);
    return { toAssess, blocked: null };
  }
  const budget = await reserveBudget(
    candidates.length * (await averageCost("triage", false, ESTIMATE.triage)),
    { workflow: opts.workflow, stage: "triage", userId: account.id, runId: opts.runId },
    { perUser: !account.isAdmin },
  );
  if (!budget.ok) return { toAssess: [], blocked: "budget_exceeded" };

  let blocked: AiErrorKind | null = null;
  const verdicts = await mapWithConcurrency(candidates, 12, async (c) =>
    blocked
      ? null
      : triage(topicsList, c.publication, account.student, { workflow: opts.workflow, userId: account.id, runId: opts.runId, topicId: c.topicId }).then(
          (outcome) => {
            if (!outcome.ok) blocked = outcome.kind;
            return outcome.ok ? outcome.verdict : null;
          },
        ),
  ).finally(() => budget.release());
  if (blocked) return { toAssess: [], blocked };

  const toAssess: Candidate[] = [];
  const screenedOut: { c: Candidate; v: TriageVerdict }[] = [];
  candidates.forEach((c, i) => {
    const v = verdicts[i]!;
    const check = byTopic.get(c.topicId);
    if (check) {
      check.triaged = (check.triaged ?? 0) + 1;
      if (v.escalated) check.escalated = (check.escalated ?? 0) + 1;
      if (v.failedOpen) check.screenFailedOpen = (check.screenFailedOpen ?? 0) + 1;
    }
    // A small sample of rejections is assessed anyway (see inScreenAudit).
    // A declined record is never audited: that would send a refusal to the assessment model.
    if (!v.pass && !v.declined && inScreenAudit(c.publication.id)) v.audit = true;
    if (!v.pass && !v.audit) {
      screenedOut.push({ c, v });
      if (check) {
        check.screenedOut = (check.screenedOut ?? 0) + 1;
        const kind = v.declined ? "declined" : (v.relevanceKind ?? "unknown");
        check.screenedKinds = { ...(check.screenedKinds ?? {}), [kind]: (check.screenedKinds?.[kind] ?? 0) + 1 };
      }
    } else if (toAssess.length < opts.assessCap || v.audit) {
      toAssess.push({ ...c, triage: storedTriage(v) });
    } else {
      leftover.set(c.topicId, [...(leftover.get(c.topicId) ?? []), c]);
    }
  });
  await upsertPublications(screenedOut.map((s) => s.c.publication));
  await saveScreened(
    screenedOut.map(({ c, v }) => ({
      userId: account.id,
      runId: opts.runId,
      topicId: c.topicId,
      publicationId: c.publication.id,
      prefilterScore: c.prefilter,
      reassess: c.reassess,
      discovery: c.discovery,
      profileHash: c.profileHash,
      triage: storedTriage(v),
    })),
  );
  return { toAssess, blocked: null };
}

/** After screening, the queue counts reflect what goes to the full assessment. */
function recountQueued(checks: TopicCheck[], toAssess: Candidate[], leftover: Map<string, Candidate[]>): void {
  for (const check of checks) {
    const mine = toAssess.filter((c) => c.topicId === check.topicId);
    check.queued = mine.length;
    check.queuedIds = mine.map((c) => c.publication.id);
    const rest = leftover.get(check.topicId) ?? [];
    check.deferred = rest.length;
    check.bestDeferredScore = Math.max(0, ...rest.map((c) => c.prefilter));
    for (const a of check.angles ?? []) a.queued = mine.filter((c) => c.angle === a.id).length;
  }
}

/** Which source key a stored record belongs to. */
function sourceOfOrigin(origin: Publication["origin"]): SourceKey {
  return origin === "fda" || origin === "ema" ? "regulatory" : origin;
}

// ------------------------------------------------------------ completion

/**
 * Close a run: count what its assessments found per topic, mark fully
 * checked topics, and log the outcome. A topic with a failed source is not
 * marked checked, so its next window still covers what was missed.
 */
async function completeRun(run: RunRecord, topicsList: MonitoringTopic[]): Promise<RunDiagnostics> {
  const evaluations = await runEvaluations(run.id);
  const sensitivity = new Map(topicsList.map((t) => [t.id, t.sensitivity]));
  const diagnostics: RunDiagnostics = {
    ...run.diagnostics,
    topics: run.diagnostics.topics.map((check) => {
      // What this topic searched for is counted against it; what the AI
      // filed under it decides its developments.
      const queued = check.queuedIds ? new Set(check.queuedIds) : null;
      const searched = evaluations.filter((e) =>
        queued ? queued.has(e.publicationId) : e.topicId === check.topicId,
      );
      const filed = evaluations.filter((e) => e.topicId === check.topicId && e.status === "done" && e.assessment);
      const level = sensitivity.get(check.topicId) ?? "balanced";
      const rejected: Record<string, number> = {};
      for (const e of searched) {
        if (e.status !== "done" || !e.assessment || isDevelopment(e.assessment, level)) continue;
        const kind = e.assessment.relevanceKind ?? "unknown";
        rejected[kind] = (rejected[kind] ?? 0) + 1;
      }
      const failedKinds: Record<string, number> = {};
      for (const e of searched) {
        if (e.status === "failed") failedKinds[kindOfError(e.error)] = (failedKinds[kindOfError(e.error)] ?? 0) + 1;
      }
      const isFinal = (e: { status: string; error: string | null }) =>
        e.status === "failed" && TERMINAL_KINDS.has(kindOfError(e.error) as AiErrorKind);
      const cost = searched.reduce(
        (n, e) => n + (e.assessment?.usage ? costUsd(e.assessment.usage, e.assessment.model) : 0),
        0,
      );
      return {
        ...check,
        rejected,
        failedKinds,
        costUsd: Math.round(cost * 10000) / 10000,
        assessed: searched.filter((e) => e.status === "done").length,
        failedAssessments: searched.filter((e) => e.status === "failed" && !isFinal(e)).length,
        finalFailures: searched.filter(isFinal).length,
        developments: filed.filter((e) => isDevelopment(e.assessment!, level)).length,
        highPriority: filed.filter((e) => isHighPriority(e.assessment!, level)).length,
        highlyRelevant: filed.filter((e) => e.assessment!.relevance.score >= 75).length,
      };
    }),
    durationMs: Date.now() - Date.parse(run.createdAt),
  };

  const queued = diagnostics.topics.reduce((n, t) => n + t.queued, 0);
  const assessed = diagnostics.topics.reduce((n, t) => n + (t.assessed ?? 0), 0);
  const allFailed = queued > 0 && evaluations.length > 0 && evaluations.every((e) => e.status === "failed");
  const completedAt = new Date().toISOString();
  // The most common AI failure, if failures dominated: reported as "could
  // not assess", never as a quiet topic.
  const kinds = new Map<string, number>();
  for (const e of evaluations) if (e.status === "failed") kinds.set(kindOfError(e.error), (kinds.get(kindOfError(e.error)) ?? 0) + 1);
  const [topKind, topCount] = [...kinds.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  if (topKind && topKind in AI_FAILURE_COPY) diagnostics.aiFailure = { kind: topKind, count: topCount };

  await updateRun(run.id, {
    status: allFailed ? "failed" : "complete",
    diagnostics,
    error: allFailed
      ? topKind && topKind in AI_FAILURE_COPY
        ? aiFailureMessage(topKind as AiErrorKind)
        : "No candidates could be assessed. They will be retried in the next check."
      : null,
    completedAt,
  });
  if (topKind && BLOCKING_KINDS.has(topKind as AiErrorKind)) await alertAdmins(topKind as AiErrorKind, `run ${run.id}`);

  // The batched part of a look-back: the look-back run already marked the
  // topic; this run's completion time must not move its monitoring window.
  if (!allFailed && !run.diagnostics.deferredFrom) {
    // Fully checked: every source answered and every candidate was assessed
    // (or failed for good, which a later check would not change).
    const clean = diagnostics.topics.filter(
      (t) =>
        Object.values(t.sources).every((s) => s && s.status !== "failed") && !t.failedAssessments,
    );
    await markTopicsChecked(
      clean.map((t) => t.topicId),
      completedAt,
      clean.filter((t) => t.backfill).map((t) => t.topicId),
    );
  }

  log("run", {
    run: run.id,
    user: run.userId,
    mode: run.mode,
    status: allFailed ? "failed" : "complete",
    assessed,
    durationMs: diagnostics.durationMs,
    topics: diagnostics.topics.map((t) => ({
      topic: t.topicId,
      diagnosis: diagnoseTopic(t, "complete").state,
      window: t.window,
      backfill: t.backfill,
      sources: Object.fromEntries(
        Object.entries(t.sources).map(([k, s]) => [k, `${s!.status}:${s!.fetched}/${s!.scanned}:${s!.matched}`]),
      ),
      matched: t.matched,
      excluded: t.excluded,
      alreadyAssessed: t.alreadyAssessed,
      queued: t.queued,
      deferred: t.deferred,
      developments: t.developments,
    })),
  });
  return diagnostics;
}

// ---------------------------------------------------------------- manual

export type StartResult =
  | { ok: true; runId: string }
  | { ok: false; reason: "cooldown"; retryAt: string }
  | { ok: false; reason: "running"; runId: string }
  | { ok: false; reason: "no_topics" };

/** Claim a manual run for this user, enforcing the cooldown. */
export async function startManual(account: Account): Promise<StartResult> {
  const [latest] = await recentRuns(account.id, { limit: 1, mode: "manual" });
  if (latest && (latest.status === "running" || latest.status === "evaluating") && !(await failIfStale(latest))) {
    return { ok: false, reason: "running", runId: latest.id };
  }
  const active = (await listTopics(account.id)).filter((t) => t.active);
  if (!active.length) return { ok: false, reason: "no_topics" };

  // Admins get a short cooldown rather than none, which still stops a double
  // click from starting (and paying for) two runs.
  const cooldown = account.isAdmin ? 30_000 : MANUAL_COOLDOWN_MS;
  if (!(await claimOnDemandSlot(account.id, cooldown))) {
    const fresh = await getAccount(account.id);
    const retryAt = Date.parse(fresh?.lastOnDemandAt ?? new Date().toISOString()) + cooldown;
    return { ok: false, reason: "cooldown", retryAt: new Date(retryAt).toISOString() };
  }
  const runId = await createRun({ userId: account.id, mode: "manual" });
  await track(account.id, "check_started", { topics: active.length });
  return { ok: true, runId };
}

/**
 * If a run has outlived its function, mark it and its pending items failed.
 * Returns true when it did. Called from the progress endpoint so a dead run
 * frees the UI within minutes rather than at the next cron.
 */
export async function failIfStale(run: RunRecord): Promise<boolean> {
  const age = Date.now() - Date.parse(run.createdAt);
  const open = run.status === "running" || run.status === "evaluating";
  const stale =
    open &&
    ((run.mode === "manual" && age > STALE_MANUAL_MS) ||
      ((run.mode === "scheduled" || run.mode === "onboarding") && !run.batchId && age > STALE_UNSUBMITTED_MS));
  if (!stale) return false;
  await abandonRun(run.id, "timed out", "The check took too long and was stopped. Nothing was marked as checked; try again.");
  log("run-stale", { run: run.id, user: run.userId, mode: run.mode });
  return true;
}

/** Fail a run and its pending assessments. Its topics are not marked checked. */
async function abandonRun(runId: string, itemReason: string, message: string, kind?: AiErrorKind): Promise<void> {
  await releaseRunReservations(runId);
  for (const p of await pendingEvaluations(runId)) {
    await saveEvaluation(p.userId, p.publicationId, runId, { ok: false, reason: itemReason, kind });
  }
  const run = kind ? await getRun(runId) : null;
  await updateRun(runId, {
    status: "failed",
    error: message,
    completedAt: new Date().toISOString(),
    ...(run && kind ? { diagnostics: { ...run.diagnostics, aiFailure: { kind, count: run.diagnostics.topics.reduce((n, t) => n + t.queued, 0) } } } : {}),
  });
}

/** The failure kind stored at the start of an evaluation's error ("no_credit: ..."). */
function kindOfError(error: string | null): string {
  const m = error?.match(/^([a-z_]+):/);
  return m ? m[1] : "unknown";
}

/** A run that cannot assess anything: say why, in the words a student sees. */
function aiFailureMessage(kind: AiErrorKind): string {
  return `${AI_FAILURE_COPY[kind]} They will be assessed in the next check.`;
}

/**
 * Assess candidates now, with direct calls (manual and onboarding checks).
 * Checks the spending limit first, and stops sending work as soon as a
 * failure that will hit every call (no credit, bad key, limit) appears.
 */
async function assessDirect(
  account: Account,
  topicsList: MonitoringTopic[],
  candidates: Candidate[],
  runId: string,
  workflow: "monitoring" | "onboarding",
): Promise<void> {
  if (!candidates.length) return;
  const estimate = candidates.length * (await averageCost("assessment", false, ESTIMATE.assessmentDirect));
  const budget = await reserveBudget(estimate, { workflow, stage: "assessment", userId: account.id, runId }, { perUser: !account.isAdmin });
  if (!budget.ok) {
    log("budget", { run: runId, user: account.id, scope: budget.scope, spent: budget.spent, limit: budget.limit });
    for (const c of candidates) {
      await saveEvaluation(account.id, c.publication.id, runId, { ok: false, reason: "daily spending limit reached", kind: "budget_exceeded" });
    }
    await recordUsage([{ workflow, stage: "assessment", userId: account.id, runId, model: env.model(), ok: false, errorKind: "budget_exceeded" }]);
    return;
  }
  let blocked: AiErrorKind | null = null;
  try {
    await mapWithConcurrency(candidates, 8, async (c) => {
      const outcome: EvaluationOutcome = blocked
        ? { ok: false, reason: "not sent after an earlier failure", kind: blocked }
        : await evaluateNow(topicsList, c.publication, account.student, { workflow, userId: account.id, runId, topicId: c.topicId });
      if (!outcome.ok && outcome.kind && BLOCKING_KINDS.has(outcome.kind)) blocked = outcome.kind;
      await saveEvaluation(account.id, c.publication.id, runId, outcome);
    });
  } finally {
    await budget.release();
  }
}

/**
 * Submit candidates as a Message Batch (half price) under `runId`, which
 * must already exist. The batch's estimated cost is reserved against the
 * spending limits until finalizeRuns collects it, so batches submitted in
 * parallel cannot overspend together. Every candidate gets a pending row
 * first, so none can go missing between submission and collection.
 */
async function submitRunBatch(
  account: Account,
  labelled: MonitoringTopic[],
  toAssess: Candidate[],
  runId: string,
  workflow: "monitoring" | "onboarding",
): Promise<{ ok: true; batchId: string } | { ok: false; kind: AiErrorKind }> {
  const estimate = toAssess.length * (await averageCost("assessment", true, ESTIMATE.assessmentBatch));
  const reservation = await reserveBudget(
    estimate,
    { workflow, stage: "assessment", userId: account.id, runId },
    { perUser: !account.isAdmin, batch: true },
  );
  if (!reservation.ok) {
    log("budget", { run: runId, user: account.id, scope: reservation.scope, spent: reservation.spent, limit: reservation.limit });
    await recordUsage([{ workflow, stage: "assessment", userId: account.id, runId, model: env.model(), ok: false, errorKind: "budget_exceeded" }]);
    return { ok: false, kind: "budget_exceeded" };
  }
  try {
    // Batch custom ids allow only [A-Za-z0-9_-], up to 64 characters.
    const compact = runId.replace(/-/g, "");
    const requests: BatchRequest[] = toAssess.map((c, i) => ({
      customId: `${compact}_${i}`,
      topics: labelled,
      publication: c.publication,
      student: account.student,
    }));
    await upsertPublications(toAssess.map((c) => c.publication));
    await insertPendingEvaluations(toAssess.map((c, i) => pendingRow(account.id, runId, c, requests[i].customId)));
    const batchId = await submitBatch(requests);
    await updateRun(runId, { status: "evaluating", batchId });
    return { ok: true, batchId };
  } catch (error) {
    await reservation.release();
    throw error;
  }
}

/**
 * Email the admins when AI work is blocked for everyone (no credit, bad key,
 * spending limit). At most once per kind every 12 hours.
 */
async function alertAdmins(kind: AiErrorKind, context: string): Promise<void> {
  try {
    if (!emailConfigured() || !env.adminEmails().length) return;
    const recent = await recentAdminAlert(kind, 12 * 3_600_000);
    if (recent) return;
    await sendAdminAlert(
      `PaperPuffin: AI assessments blocked (${kind})`,
      `PaperPuffin could not assess papers: ${kind}. ${
        kind === "no_credit"
          ? "The Anthropic account is out of credit; add credit in the Anthropic Console."
          : kind === "budget_exceeded"
            ? `The daily AI spending limit was reached (SIGNAL_DAILY_AI_BUDGET_USD = $${BUDGET.dailyUsd}).`
            : "The Anthropic API key was rejected."
      } Affected work is retried in the next check. Context: ${context}.`,
    );
    await recordUsage([{ workflow: "system", stage: "admin_alert", model: kind, ok: true }]);
  } catch (error) {
    console.error("[paperpuffin:admin-alert] failed", error);
  }
}

/**
 * Retrieve, screen and assess now, while someone may be waiting: manual
 * checks and onboarding look-backs. `searched` are the topics to search;
 * `labelled` are all the user's active topics, which the AI judges against.
 */
async function checkAndAssessNow(
  account: Account,
  searched: MonitoringTopic[],
  labelled: MonitoringTopic[],
  runId: string,
  opts: {
    cap: number;
    max: number;
    deadline: number;
    now: number;
    shared: SharedFeeds;
    workflow: "monitoring" | "onboarding";
    /** Assess at most this many now; send the other eligible candidates to the batch (onboarding look-back). */
    immediate?: number;
  },
): Promise<void> {
  const { candidates, checks, leftover, assessCap } = await gather(account, searched, opts.shared, opts);
  const diagnostics: RunDiagnostics = { topicOrder: labelled.map((t) => t.id), topics: checks };
  await updateRun(runId, { status: candidates.length ? "evaluating" : "running", diagnostics });

  const screened = await screenCandidates(account, labelled, candidates, checks, leftover, {
    assessCap,
    runId,
    workflow: opts.workflow,
  });
  const { blocked } = screened;
  let toAssess = screened.toAssess;
  if (!blocked && opts.immediate !== undefined && toAssess.length > opts.immediate) {
    const { now, later } = splitLookback(toAssess, opts.immediate);
    toAssess = now;
    const batched = await deferToBatch(account, labelled, later, runId, checks);
    // A batch that could not be submitted: its candidates are carried
    // forward instead, to the next scheduled check.
    if (!batched) for (const c of later) leftover.set(c.topicId, [...(leftover.get(c.topicId) ?? []), c]);
  }
  recountQueued(checks, toAssess, leftover);
  await updateRun(runId, { diagnostics });
  await carryForward(account.id, checks, leftover, opts.now);
  if (blocked) {
    // Record what would have been assessed, so it is retried and counted.
    const unread = candidates.filter((c) => !toAssess.includes(c));
    await upsertPublications(unread.map((c) => c.publication));
    await insertPendingEvaluations(unread.map((c) => pendingRow(account.id, runId, c)));
    await abandonRun(runId, "not screened", aiFailureMessage(blocked), blocked);
    if (BLOCKING_KINDS.has(blocked)) await alertAdmins(blocked, `${opts.workflow} run ${runId}`);
    return;
  }

  await upsertPublications(toAssess.map((c) => c.publication));
  await insertPendingEvaluations(toAssess.map((c) => pendingRow(account.id, runId, c)));
  await assessDirect(account, labelled, toAssess, runId, opts.workflow);
}

/**
 * Send the rest of a look-back's eligible candidates to the half-price
 * batch, under a run of their own (linked by deferredFrom) that the daily
 * finalize collects like a scheduled run. Every candidate gets a pending
 * row, so it is shown as being assessed and never re-gathered or lost.
 * Returns false when nothing was submitted (spending limit or API failure);
 * the caller then carries the candidates forward instead.
 */
async function deferToBatch(
  account: Account,
  labelled: MonitoringTopic[],
  later: Candidate[],
  fromRunId: string,
  checks: TopicCheck[],
): Promise<boolean> {
  if (!later.length) return true;
  const batchRunId = randomUUID();
  const topics = checks
    .filter((check) => later.some((c) => c.topicId === check.topicId))
    .map((check) => {
      const mine = later.filter((c) => c.topicId === check.topicId);
      return { ...check, backfill: false, queued: mine.length, queuedIds: mine.map((c) => c.publication.id), deferred: 0, carriedOut: 0, batched: 0 };
    });
  await createRun({
    id: batchRunId,
    userId: account.id,
    mode: "onboarding",
    status: "running",
    diagnostics: { topicOrder: labelled.map((t) => t.id), topics, deferredFrom: fromRunId },
  });
  try {
    const submitted = await submitRunBatch(account, labelled, later, batchRunId, "onboarding");
    if (submitted.ok) {
      for (const check of checks) check.batched = later.filter((c) => c.topicId === check.topicId).length;
      log("lookback-batched", { run: fromRunId, batchRun: batchRunId, batched: later.length });
      return true;
    }
  } catch (error) {
    console.error(`[paperpuffin:run] could not batch look-back candidates for run ${fromRunId}`, error);
    // Pending rows written before the failure are released for the next check.
    for (const p of await pendingEvaluations(batchRunId)) {
      await saveEvaluation(p.userId, p.publicationId, batchRunId, { ok: false, reason: "batch not submitted", kind: "network" });
    }
  }
  // Not a failed check for the topic: its candidates are carried forward.
  await releaseRunReservations(batchRunId);
  await updateRun(batchRunId, {
    status: "complete",
    diagnostics: { topicOrder: labelled.map((t) => t.id), topics: [], deferredFrom: fromRunId },
    error: "Batch not submitted; candidates carried to the next scheduled check.",
    completedAt: new Date().toISOString(),
  });
  log("lookback-batch-failed", { run: fromRunId, carried: later.length });
  return false;
}

function pendingRow(userId: string, runId: string, c: Candidate, customId?: string) {
  return {
    userId,
    runId,
    topicId: c.topicId,
    publicationId: c.publication.id,
    prefilterScore: c.prefilter,
    customId,
    reassess: c.reassess,
    discovery: c.discovery,
    profileHash: c.profileHash,
    triage: c.triage,
  };
}

/** Full assessments for a new topic's first look-back from onboarding (the backfill adds BACKFILL_CANDIDATES). */
const ONBOARDING_CANDIDATES = MANUAL_CANDIDATES;

/**
 * A new topic's first 90-day look-back, run right after the topic is created
 * (from `after()`, so the student is not kept waiting). Claimed once per
 * topic, so retries and edits never start a second one. Searches only the
 * new topic; the AI judges against all the user's topics as usual. If it
 * fails, the topic stays un-backfilled and the next scheduled check does it.
 */
export async function runInitialCheck(account: Account, topicId: string): Promise<void> {
  if (!(await claimInitialCheck(topicId))) return;
  const active = (await listTopics(account.id)).filter((t) => t.active);
  const topic = active.find((t) => t.id === topicId);
  if (!topic) return;
  const runId = await createRun({ userId: account.id, mode: "onboarding" });
  try {
    const now = Date.now();
    const deadline = now + 120_000;
    // The daily bioRxiv/medRxiv feeds add nothing to a 90-day look-back
    // (Europe PMC covers those preprints); the regulatory feeds are small.
    const shared: SharedFeeds = topic.sources.includes("regulatory")
      ? { regulatory: await fetchRegulatory({ from: daysBefore(isoDay(now), BACKFILL_DAYS), to: isoDay(now), deadline }) }
      : {};
    await checkAndAssessNow(account, [topic], active, runId, {
      cap: ONBOARDING_CANDIDATES,
      max: MANUAL_MAX,
      deadline,
      now,
      shared,
      workflow: "onboarding",
      immediate: LOOKBACK_IMMEDIATE,
    });
    const run = (await getRun(runId))!;
    if (run.status !== "failed") await completeRun(run, active);
    log("initial-check", { run: runId, user: account.id, topic: topicId, durationMs: Date.now() - now });
  } catch (error) {
    console.error(`[paperpuffin:run] initial check ${runId} failed`, error);
    await abandonRun(runId, "run failed", "The first look-back stopped before it finished. It will run with the next scheduled check.").catch(() => {});
  }
}

/** Run a manual check to completion. */
export async function runManual(account: Account, runId: string): Promise<void> {
  try {
    const now = Date.now();
    const active = (await listTopics(account.id)).filter((t) => t.active);
    const deadline = now + 55_000;
    // bioRxiv pages at ~30 records per 2s: a manual check reads two days of
    // the feeds; Europe PMC covers anything older.
    const shared = await fetchSharedFeeds(active, { from: isoDay(now - 2 * DAY), to: isoDay(now) }, deadline);
    await checkAndAssessNow(account, active, active, runId, {
      cap: MANUAL_CANDIDATES,
      max: MANUAL_MAX,
      deadline,
      now,
      shared,
      workflow: "monitoring",
    });

    const run = (await getRun(runId))!;
    await completeRun(run, active);
    await sendAlerts(account, active, runId);
  } catch (error) {
    console.error(`[paperpuffin:run] manual run ${runId} failed`, error);
    await abandonRun(runId, "run failed", "Something went wrong during the check. Nothing was marked as checked; try again.");
  }
}

// ------------------------------------------------------------- scheduled

export interface SweepReport {
  accounts: number;
  runs: number;
  requests: number;
  batchIds: string[];
  /** Accounts not reached before the time budget ran out; re-run the sweep. */
  skipped: number;
}

/**
 * Scheduled step 1: retrieve and screen for every approved account, and
 * submit each account's candidates as a Message Batch. A run row is created
 * only once its batch has been accepted, so a failure part-way never leaves
 * a run that nothing will finish; accounts not reached are picked up by a
 * re-run.
 */
/** Accounts checked at once in the scheduled sweep. */
const SWEEP_CONCURRENCY = 4;

interface SweepState {
  blocked: AiErrorKind | null;
}

/**
 * One account's scheduled check: retrieve, screen, then submit the full
 * assessments as a Message Batch, collected by finalizeRuns().
 */
async function sweepAccount(
  account: Account,
  active: MonitoringTopic[],
  shared: SharedFeeds,
  state: SweepState,
  report: SweepReport,
): Promise<void> {
  let openRun: string | null = null;
  try {
    // Cron can retry or be triggered by hand: one scheduled run per user
    // per 12 hours.
    const [previous] = await recentRuns(account.id, { limit: 1, mode: "scheduled" });
    if (previous && Date.now() - Date.parse(previous.createdAt) < 12 * 3_600_000) return;

    const now = Date.now();
    const { candidates, checks, leftover, assessCap } = await gather(account, active, shared, {
      cap: SCHEDULED_CANDIDATES,
      max: SCHEDULED_MAX,
      // Room for one AI strategy (only when a topic has none) plus searches.
      deadline: now + 50_000,
      now,
    });
    const runId = randomUUID();
    const diagnostics: RunDiagnostics = { topicOrder: active.map((t) => t.id), topics: checks };
    // The run row exists before anything is paid for, so a failure part-way
    // can never orphan a batch. A run left without a batch is failed by
    // failIfStale and its topics re-checked next time.
    await createRun({ id: runId, userId: account.id, mode: "scheduled", status: "running", diagnostics });
    openRun = runId;

    const unread = async (list: Candidate[], kind: AiErrorKind) => {
      await upsertPublications(list.map((c) => c.publication));
      await insertPendingEvaluations(list.map((c) => pendingRow(account.id, runId, c)));
      await abandonRun(runId, "not submitted", aiFailureMessage(kind), kind);
      report.runs += 1;
    };
    if (state.blocked && candidates.length) return await unread(candidates, state.blocked);

    const { toAssess, blocked } = await screenCandidates(account, active, candidates, checks, leftover, {
      assessCap,
      runId,
      workflow: "monitoring",
    });
    recountQueued(checks, toAssess, leftover);
    await updateRun(runId, { diagnostics });
    await carryForward(account.id, checks, leftover, now);
    if (blocked) {
      if (BLOCKING_KINDS.has(blocked)) {
        state.blocked = blocked;
        await alertAdmins(blocked, "scheduled sweep (screening)");
      }
      return await unread(candidates, blocked);
    }

    if (!toAssess.length) {
      await completeRun((await getRun(runId))!, active);
      report.runs += 1;
      return;
    }

    const submitted = await submitRunBatch(account, active, toAssess, runId, "monitoring");
    if (!submitted.ok) return await unread(toAssess, submitted.kind);
    report.runs += 1;
    report.requests += toAssess.length;
    report.batchIds.push(submitted.batchId);
  } catch (error) {
    console.error(`[paperpuffin:run] scheduled sweep failed for account ${account.id}`, error);
    // Tell an AI failure (credit, key, rate limit) apart from our own bugs.
    const kind = aiFailureKind(error);
    if (kind) {
      await recordUsage([{ workflow: "monitoring", stage: "assessment", userId: account.id, runId: openRun, model: env.model(), ok: false, errorKind: kind }]);
      if (BLOCKING_KINDS.has(kind)) {
        state.blocked = kind;
        await alertAdmins(kind, "scheduled sweep");
      }
    }
    if (openRun) {
      await abandonRun(
        openRun,
        "not submitted",
        kind ? aiFailureMessage(kind) : "The scheduled check could not be submitted. It will run again tomorrow.",
        kind ?? undefined,
      ).catch(() => {});
    }
  }
}

export async function runScheduledSweep(): Promise<SweepReport> {
  const started = Date.now();
  const [accounts, allTopics] = await Promise.all([listApprovedAccounts(), topicsByUser()]);
  // A topic whose onboarding look-back started in the last two hours is left
  // to it, so the same 90 days are not searched and paid for twice.
  const busy = (t: MonitoringTopic) =>
    !t.backfilledAt && t.initialCheckClaimedAt && started - Date.parse(t.initialCheckClaimedAt) < 2 * 3_600_000;
  const due = accounts
    .map((account) => ({ account, active: (allTopics.get(account.id) ?? []).filter((t) => t.active && !busy(t)) }))
    .filter((a) => a.active.length > 0);

  // bioRxiv alone takes ~45s for two days; give the shared feeds most of the
  // budget up front, since every user reuses them.
  const shared = await fetchSharedFeeds(
    due.flatMap((d) => d.active),
    { from: isoDay(started - 2 * DAY), to: isoDay(started) },
    started + 120_000,
  );

  const report: SweepReport = { accounts: due.length, runs: 0, requests: 0, batchIds: [], skipped: 0 };
  // Set when the AI service refuses all work (no credit, bad key, limit):
  // later accounts are still searched, but their runs fail with that reason
  // instead of each paying for a rejected submission.
  const state: SweepState = { blocked: null };
  // A few accounts at a time: searching and screening are mostly waiting on
  // the network. PubMed requests share one rate limiter across accounts.
  await mapWithConcurrency(due, SWEEP_CONCURRENCY, async ({ account, active }) => {
    if (Date.now() - started > SWEEP_BUDGET_MS) {
      report.skipped += 1;
      return;
    }
    await sweepAccount(account, active, shared, state, report);
  });
  log("sweep", { ...report, durationMs: Date.now() - started });
  return report;
}

export interface FinalizeReport {
  batchesChecked: number;
  runsCompleted: number;
  staleFailed: number;
  alertsSent: number;
  digestsBuilt: number;
  digestsEmailed: number;
}

/**
 * Scheduled step 2 (safe to call any time): collect finished batches, close
 * their runs, send alerts, then build any digests that are due.
 */
export async function finalizeRuns(): Promise<FinalizeReport> {
  let open = await listOpenRuns();
  // Under a test restriction, only touch runs of matching accounts: collecting
  // another account's batch or retrying its declined records spends AI credit
  // and writes results for a real user.
  if (restrictionActive()) {
    const allowed = new Set((await listApprovedAccounts()).map((a) => a.id));
    open = open.filter((run) => allowed.has(run.userId));
  }
  const report: FinalizeReport = {
    batchesChecked: 0,
    runsCompleted: 0,
    staleFailed: 0,
    alertsSent: 0,
    digestsBuilt: 0,
    digestsEmailed: 0,
  };

  for (const run of open) {
    if (await failIfStale(run)) report.staleFailed += 1;
  }

  for (const run of open) {
    // Scheduled runs, and the batched part of an onboarding look-back.
    if (!run.batchId || run.status !== "evaluating") continue;
    report.batchesChecked += 1;
    try {
      const pending = await pendingEvaluations(run.id);
      const byCustomId = new Map(pending.map((p) => [p.customId, p.publicationId]));
      const workflow = run.mode === "onboarding" ? ("onboarding" as const) : ("monitoring" as const);
      const status = await collectBatch(run.batchId, run.diagnostics.topicOrder, {
        userId: run.userId,
        runId: run.id,
        publicationOf: (id) => byCustomId.get(id),
        workflow,
      });
      if (!status.done) continue;
      // The batch's real usage is now recorded; drop its reserved estimate.
      await releaseRunReservations(run.id);
      const [account, active] = await Promise.all([getAccount(run.userId), listTopics(run.userId)]);
      const retryable: string[] = [];
      for (const p of pending) {
        const outcome: EvaluationOutcome = (p.customId && status.results.get(p.customId)) || {
          ok: false,
          reason: "missing from batch results",
          kind: "network",
        };
        // Safety refusals are saved as declined and never retried or sent to
        // another model. Technical failures (rate limit, overload, network,
        // unreadable answer) get one direct retry on the same model.
        if (!outcome.ok && outcome.kind && (TRANSIENT_KINDS.has(outcome.kind) || outcome.kind === "malformed")) retryable.push(p.publicationId);
        else await saveEvaluation(p.userId, p.publicationId, run.id, outcome);
      }
      const ordered = run.diagnostics.topicOrder
        .map((id) => active.find((t) => t.id === id))
        .filter((t): t is MonitoringTopic => Boolean(t));
      const candidates = (await publicationsByIds(retryable)).slice(0, MAX_BATCH_RETRIES);
      // Retries are full price, so they are held to the spending limit too.
      const retryEstimate = candidates.length * (await averageCost("assessment", false, ESTIMATE.assessmentDirect));
      const reservation = candidates.length
        ? await reserveBudget(retryEstimate, { workflow, stage: "assessment", userId: run.userId, runId: run.id }, { perUser: !account?.isAdmin })
        : null;
      const retry = reservation?.ok ? candidates : [];
      if (candidates.length && !reservation?.ok) log("batch-retry-over-budget", { run: run.id, retryable: candidates.length });
      try {
        await mapWithConcurrency(retry, 6, async (pub) => {
          await saveEvaluation(
            run.userId,
            pub.id,
            run.id,
            await evaluateNow(ordered, pub, account?.student, { workflow, userId: run.userId, runId: run.id }),
          );
        });
      } finally {
        if (reservation?.ok) await reservation.release();
      }
      // Not retried now (over the retry cap or the spending limit): saved as
      // the transient failure it was, so a later check picks it up again.
      for (const id of retryable) {
        if (!retry.some((p) => p.id === id)) {
          await saveEvaluation(run.userId, id, run.id, { ok: false, reason: "not retried in this check", kind: reservation && !reservation.ok ? "budget_exceeded" : "rate_limited" });
        }
      }
      if (retryable.length) log("batch-retry", { run: run.id, retryable: retryable.length, retried: retry.length });
      await completeRun(run, active);
      report.runsCompleted += 1;
      if (account) report.alertsSent += await sendAlerts(account, active, run.id);
    } catch (error) {
      console.error(`[paperpuffin:run] finalizing run ${run.id} failed`, error);
    }
  }

  const digests = await buildDueDigests();
  report.digestsBuilt = digests.built;
  report.digestsEmailed = digests.emailed;
  log("finalize", { ...report });
  return report;
}

// ------------------------------------------------------- alerts & digests

/** Whether this account wants an immediate email for high-priority developments. */
function wantsAlerts(account: Account): boolean {
  if (account.digestFrequency === "important_only") return true;
  // A content-triggered briefing goes out within a day for anything worth
  // reading first, so a separate alert would only duplicate it.
  if (account.digestFrequency === "smart") return false;
  // A daily digest already leads with them; "off" means no email at all.
  return account.alertsEnabled && (account.digestFrequency === "weekly" || account.digestFrequency === "monthly");
}

/** Email high-priority developments from one run. Returns 1 if an alert was sent. */
async function sendAlerts(account: Account, topicsList: MonitoringTopic[], runId: string): Promise<number> {
  if (!wantsAlerts(account) || !emailConfigured()) return 0;
  const [items, state] = await Promise.all([
    recentItems(account.id, { since: new Date(Date.now() - 2 * DAY), minRelevance: 40, limit: 200 }),
    getItemState(account.id),
  ]);
  const entries = selectDigestEntries(
    items.filter((i) => i.runId === runId),
    topicsList,
    account.weights,
    new Set(state.dismissedIds),
    { start: 0, end: Date.now() + 1 },
  ).filter((e) => e.highPriority);
  if (!entries.length) return 0;

  const claimed = new Set(await claimAlerts(account.id, entries.map((e) => e.item.publication.id)));
  const toSend = entries.filter((e) => claimed.has(e.item.publication.id));
  if (!toSend.length) return 0;
  try {
    const names = new Map(topicsList.map((t) => [t.id, t.profile.program]));
    await sendAlertEmail(account, toSend, names);
    log("alert", { user: account.id, run: runId, items: toSend.length });
    return 1;
  } catch (error) {
    await releaseAlerts(account.id, [...claimed]);
    console.error(`[paperpuffin:alert] alert email failed for account ${account.id}`, error);
    return 0;
  }
}

/** Each topic's latest monitoring state, for a digest's status section. */
async function topicStatuses(userId: string, topicsList: MonitoringTopic[]): Promise<DigestSummary["topics"]> {
  const runs = await recentRuns(userId, { limit: 10 });
  return topicsList
    .filter((t) => t.active)
    .map((topic) => {
      const { diagnosis } = topicStatus(topic.id, runs);
      return diagnosis
        ? { topicId: topic.id, name: topic.profile.program, state: diagnosis.state, headline: diagnosis.headline }
        : { topicId: topic.id, name: topic.profile.program, state: "not_checked" as const, headline: "Not checked yet" };
    });
}

/** How far back unsent findings are considered for a content-triggered briefing. */
const SMART_LOOKBACK_DAYS = 60;

/**
 * Content-triggered briefing for one account: send when enough worth reading
 * has built up (lib/digests/plan.ts smartDecision), otherwise wait, or send
 * a short "still watching" note after a long quiet stretch. Claims are
 * atomic, so overlapping finalize calls send at most one.
 */
async function buildSmartDigest(account: Account, topicsList: MonitoringTopic[], now: number): Promise<{ built: number; emailed: number }> {
  const nowIso = new Date(now).toISOString();
  const [items, state, sent] = await Promise.all([
    recentItems(account.id, { since: new Date(now - SMART_LOOKBACK_DAYS * DAY), minRelevance: 40, limit: 300 }),
    getItemState(account.id),
    sentPublicationIds(account.id),
  ]);
  const excluded = new Set([...state.dismissedIds, ...sent]);
  const window = { start: now - SMART_LOOKBACK_DAYS * DAY, end: now + 1 };
  const decision = smartDecision({
    unsent: selectDigestEntries(items, topicsList, account.weights, excluded, window),
    earlier: selectEarlierEntries(items, topicsList, account.weights, excluded),
    lastDigestAt: account.lastDigestAt,
    lastStatusAt: account.lastStatusAt,
    accountCreatedAt: account.createdAt,
    quietUpdates: account.flags.quiet_updates !== false,
    now,
  });
  if (decision.kind === "wait") return { built: 0, emailed: 0 };
  const names = new Map(topicsList.map((t) => [t.id, t.profile.program]));

  if (decision.kind === "status") {
    if (!(await claimStatusNote(account.id, account.lastStatusAt, nowIso))) return { built: 0, emailed: 0 };
    const digest = await createDigest({
      userId: account.id,
      frequency: "smart",
      periodStart: account.lastDigestAt ?? account.createdAt,
      periodEnd: nowIso,
      publicationIds: [],
      summary: { kind: "status", developments: 0, highPriority: 0, topics: await topicStatuses(account.id, topicsList) },
    });
    const ok = await sendStatusEmail(account, digest);
    if (ok) await markDigestEmailed(digest.id);
    log("status-note", { user: account.id, emailed: ok });
    await track(account.id, "status_note_sent", { emailed: ok });
    return { built: 1, emailed: ok ? 1 : 0 };
  }

  if (!(await claimDigestPeriod(account.id, account.lastDigestAt, nowIso))) return { built: 0, emailed: 0 };
  let stored = false;
  try {
    const digest = await createDigest({
      userId: account.id,
      frequency: "smart",
      periodStart: account.lastDigestAt ?? account.createdAt,
      periodEnd: nowIso,
      publicationIds: [...decision.entries, ...decision.discover].map((e) => e.item.publication.id),
      summary: {
        kind: "briefing",
        trigger: decision.reason,
        discoverIds: decision.discover.map((e) => e.item.publication.id),
        developments: decision.entries.length,
        highPriority: decision.entries.filter((e) => e.highPriority).length,
        topics: await topicStatuses(account.id, topicsList),
      },
    });
    stored = true;
    const ok = await sendDigestEmail(account, digest, decision.entries, names, decision.discover);
    if (ok) await markDigestEmailed(digest.id);
    log("smart-briefing", { user: account.id, trigger: decision.reason, entries: decision.entries.length, discover: decision.discover.length, emailed: ok });
    await track(account.id, "briefing_sent", {
      mode: "smart",
      trigger: decision.reason,
      entries: decision.entries.length,
      highPriority: decision.entries.filter((e) => e.highPriority).length,
      discover: decision.discover.length,
      emailed: ok,
    });
    return { built: 1, emailed: ok ? 1 : 0 };
  } catch (error) {
    console.error(`[paperpuffin:digest] smart briefing failed for account ${account.id}`, error);
    if (!stored) await releaseDigestPeriod(account.id, nowIso, account.lastDigestAt).catch(() => {});
    return { built: stored ? 1 : 0, emailed: 0 };
  }
}

/** Build (and email, when configured) every digest whose period has elapsed. */
async function buildDueDigests(): Promise<{ built: number; emailed: number }> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const [accounts, allTopics, open] = await Promise.all([listApprovedAccounts(), topicsByUser(), listOpenRuns()]);
  // A run still assessing (this morning's batch, usually) would be missing
  // from the digest; wait for it, unless it has been open for half a day.
  const waiting = new Set(
    open.filter((r) => now - Date.parse(r.createdAt) < 12 * 3_600_000).map((r) => r.userId),
  );
  let built = 0;
  let emailed = 0;

  for (const account of accounts) {
    const topicsList = allTopics.get(account.id) ?? [];
    if (!topicsList.length || waiting.has(account.id)) continue;
    if (account.digestFrequency === "smart") {
      const r = await buildSmartDigest(account, topicsList, now);
      built += r.built;
      emailed += r.emailed;
      continue;
    }
    if (!digestDue(account.digestFrequency, account.lastDigestAt, now)) continue;
    // Claim the period first, so overlapping finalize calls build it once.
    if (!(await claimDigestPeriod(account.id, account.lastDigestAt, nowIso))) continue;
    let stored = false;
    try {
      const window = digestWindow(account.digestFrequency, account.lastDigestAt, now);
      const [items, state, sent] = await Promise.all([
        recentItems(account.id, { since: new Date(window.start), minRelevance: 40, limit: 300 }),
        getItemState(account.id),
        sentPublicationIds(account.id),
      ]);
      // Never repeat a finding already sent in an earlier briefing.
      const excluded = new Set([...state.dismissedIds, ...sent]);
      const entries = selectDigestEntries(items, topicsList, account.weights, excluded, window);
      // A quiet day needs no daily email; weekly and monthly digests still
      // report a quiet period, with each topic's monitoring status.
      if (!entries.length && account.digestFrequency === "daily") continue;

      const digest = await createDigest({
        userId: account.id,
        frequency: account.digestFrequency,
        periodStart: new Date(window.start).toISOString(),
        periodEnd: nowIso,
        publicationIds: entries.map((e) => e.item.publication.id),
        summary: {
          developments: entries.length,
          highPriority: entries.filter((e) => e.highPriority).length,
          topics: await topicStatuses(account.id, topicsList),
        },
      });
      stored = true;
      built += 1;
      await track(account.id, "briefing_sent", {
        mode: account.digestFrequency,
        entries: entries.length,
        highPriority: entries.filter((e) => e.highPriority).length,
      });
      const names = new Map(topicsList.map((t) => [t.id, t.profile.program]));
      if (await sendDigestEmail(account, digest, entries, names)) {
        await markDigestEmailed(digest.id);
        emailed += 1;
      }
    } catch (error) {
      console.error(`[paperpuffin:digest] digest failed for account ${account.id}`, error);
      // Not built: give the period back so the next finalize builds it. A
      // stored digest whose email failed stays in the app, marked not emailed.
      if (!stored) await releaseDigestPeriod(account.id, nowIso, account.lastDigestAt).catch(() => {});
    }
  }
  return { built, emailed };
}

export type { RunMode };
