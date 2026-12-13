import "server-only";

import { db } from "@/lib/supabase/admin";
import type { EvaluationOutcome } from "@/lib/ai/evaluate";
import type {
  AiAssessment,
  EvaluatedItem,
  FeedbackAction,
  PaperGuide,
  Publication,
  ReadingStatus,
} from "@/lib/types";

/**
 * Publications, their per-user AI assessments, and what the user has done
 * with them. An assessment whose relevance clears its topic's threshold is a
 * development (see lib/developments.ts).
 */

// ------------------------------------------------------------ publications

interface PublicationRow {
  id: string;
  origin: Publication["origin"];
  type: Publication["type"];
  title: string;
  abstract: string;
  source: string;
  authors: string[];
  organizations: string[];
  published_at: string;
  url: string | null;
  doi: string | null;
  // Added in migration 0005; absent before it runs.
  kind?: string | null;
  first_available_at?: string | null;
  updated_at?: string | null;
}

/**
 * Postgres "undefined column" / "undefined table" (directly or via
 * PostgREST's schema cache): a migration has not been applied yet.
 */
export const isSchemaMissing = (error: { code?: string } | null) =>
  ["42703", "42P01", "PGRST204", "PGRST205"].includes(error?.code ?? "");

const LATER_COLUMNS = ["kind", "first_available_at", "updated_at"] as const;

const toRow = (p: Publication): PublicationRow => ({
  id: p.id,
  origin: p.origin,
  type: p.type,
  title: p.title,
  abstract: p.abstract,
  source: p.source,
  authors: p.authors,
  organizations: p.organizations,
  published_at: p.publishedAt,
  url: p.url ?? null,
  doi: p.doi ?? null,
  kind: p.kind ?? null,
  first_available_at: p.firstAvailableAt ?? null,
  updated_at: p.updatedAt ?? null,
});

const fromRow = (r: PublicationRow): Publication => ({
  id: r.id,
  origin: r.origin,
  type: r.type,
  title: r.title,
  abstract: r.abstract,
  source: r.source,
  authors: r.authors,
  organizations: r.organizations,
  publishedAt: r.published_at,
  url: r.url ?? undefined,
  doi: r.doi ?? undefined,
  kind: (r.kind as Publication["kind"]) ?? undefined,
  firstAvailableAt: r.first_available_at ?? undefined,
  updatedAt: r.updated_at ?? undefined,
  summary: r.abstract ? `${r.abstract.slice(0, 220).trim()}…` : r.title,
  tags: [],
});

export async function publicationsByIds(ids: string[]): Promise<Publication[]> {
  if (!ids.length) return [];
  const { data, error } = await db().from("publications").select("*").in("id", ids);
  if (error) throw error;
  return (data as PublicationRow[]).map(fromRow);
}

export async function upsertPublications(pubs: Publication[]): Promise<void> {
  // The same record can arrive from two sources in one call.
  const unique = [...new Map(pubs.map((p) => [p.id, p])).values()];
  for (let i = 0; i < unique.length; i += 500) {
    const rows = unique.slice(i, i + 500).map(toRow);
    const { error } = await db().from("publications").upsert(rows, { onConflict: "id" });
    if (!error) continue;
    if (!isSchemaMissing(error)) throw error;
    // Before migration 0005: store without the newer columns.
    const legacy = rows.map((r) => {
      const copy: Record<string, unknown> = { ...r };
      for (const c of LATER_COLUMNS) delete copy[c];
      return copy;
    });
    const { error: retry } = await db().from("publications").upsert(legacy, { onConflict: "id" });
    if (retry) throw retry;
  }
}

// ------------------------------------------------------------- evaluations

export interface AssessedKey {
  publicationId: string;
  status: "done" | "pending" | "screened" | "failed";
  topicId: string | null;
  createdAt: string;
}

/**
 * Publications this user has already had assessed (or queued), by id and by
 * DOI, so a record is never paid for twice even when a second source returns
 * it under a different id. Each entry says which topic it was filed under
 * and when, so a new topic can tell records judged before it existed.
 */
export async function assessedKeys(
  userId: string,
): Promise<{ ids: Map<string, AssessedKey>; dois: Map<string, AssessedKey> }> {
  const ids = new Map<string, AssessedKey>();
  const dois = new Map<string, AssessedKey>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db()
      .from("evaluations")
      .select("publication_id, status, topic_id, created_at, publications!inner(doi)")
      .eq("user_id", userId)
      // Screened-out records count as seen: the cheap screen is not re-run
      // daily. So do final failures (lib/ai/failures.ts TERMINAL_KINDS): a
      // safety refusal is not re-sent every day, nor is a request that cannot
      // succeed. Transient failures are left out, so a later check retries them.
      .or("status.in.(done,pending,screened),and(status.eq.failed,or(error.like.declined*,error.like.invalid_request*,error.like.malformed*))")
      .order("publication_id")
      .range(from, from + 999);
    if (error) throw error;
    for (const r of (data ?? []) as unknown as {
      publication_id: string;
      status: AssessedKey["status"];
      topic_id: string | null;
      created_at: string;
      publications: { doi: string | null };
    }[]) {
      const key = { publicationId: r.publication_id, status: r.status, topicId: r.topic_id, createdAt: r.created_at };
      ids.set(r.publication_id, key);
      if (r.publications?.doi) dois.set(r.publications.doi.toLowerCase(), key);
    }
    if (!data || data.length < 1000) return { ids, dois };
  }
}

export interface PendingRow {
  userId: string;
  runId: string;
  topicId: string;
  publicationId: string;
  prefilterScore: number;
  customId?: string;
  /**
   * Re-assess a record already assessed for another topic, replacing that
   * assessment: used when a new topic's first look-back finds records judged
   * before the topic existed.
   */
  reassess?: boolean;
  /** The cheap screen's verdict, when the record was screened before assessment. */
  triage?: unknown;
  /** "initial" for a topic's first look-back, else "monitoring". */
  discovery?: "initial" | "monitoring";
  /** The topic version (lib/discovery/angles.ts profileHash) it was ranked against. */
  profileHash?: string;
}

export async function insertPendingEvaluations(rows: PendingRow[]): Promise<void> {
  if (!rows.length) return;
  // Callers have already skipped done/pending items; this guards the race
  // where two runs for one user pick the same item at the same moment.
  const { data: taken, error: readError } = await db()
    .from("evaluations")
    .select("publication_id, status")
    .eq("user_id", rows[0].userId)
    .in("status", ["pending", "done", "screened"])
    .in("publication_id", rows.map((r) => r.publicationId));
  if (readError) throw readError;
  const status = new Map((taken ?? []).map((t) => [t.publication_id as string, t.status as string]));
  // Pending always blocks (another run owns it); done and screened block unless re-assessing.
  rows = rows.filter((r) => {
    const s = status.get(r.publicationId);
    return !s || ((s === "done" || s === "screened") && r.reassess);
  });
  if (!rows.length) return;
  const payload = rows.map((r) => ({
      user_id: r.userId,
      publication_id: r.publicationId,
      run_id: r.runId,
        topic_id: r.topicId,
        prefilter_score: r.prefilterScore,
        custom_id: r.customId ?? null,
        assessment: null,
        relevance: null,
        significance: null,
        evaluated_at: null,
        // alerted_at is left alone, so a re-assessed record is not alerted twice.
        status: "pending",
        error: null,
        discovery: r.discovery ?? null,
        profile_hash: r.profileHash ?? null,
        triage: r.triage ?? null,
      }));
  const { error } = await db().from("evaluations").upsert(payload, { onConflict: "user_id,publication_id" });
  if (!error) return;
  if (!isSchemaMissing(error)) throw error;
  const legacy = payload.map((row) => {
    const copy: Record<string, unknown> = { ...row };
    delete copy.discovery;
    delete copy.profile_hash;
    delete copy.triage;
    return copy;
  });
  const { error: retry } = await db().from("evaluations").upsert(legacy, { onConflict: "user_id,publication_id" });
  if (retry) throw retry;
}

/**
 * Store records the cheap screen ruled out, with its verdict, so they are not
 * screened again every day and the run can say why they were not read. Like
 * pending rows, a record already assessed is only replaced when re-assessing.
 */
export async function saveScreened(rows: (PendingRow & { triage: unknown })[]): Promise<void> {
  if (!rows.length) return;
  const { data: taken, error: readError } = await db()
    .from("evaluations")
    .select("publication_id, status")
    .eq("user_id", rows[0].userId)
    .in("status", ["pending", "done", "screened"])
    .in("publication_id", rows.map((r) => r.publicationId));
  if (readError) throw readError;
  const status = new Map((taken ?? []).map((t) => [t.publication_id as string, t.status as string]));
  rows = rows.filter((r) => {
    const s = status.get(r.publicationId);
    return !s || ((s === "done" || s === "screened") && r.reassess);
  });
  if (!rows.length) return;
  const payload = rows.map((r) => ({
    user_id: r.userId,
    publication_id: r.publicationId,
    run_id: r.runId,
    topic_id: r.topicId,
    prefilter_score: r.prefilterScore,
    custom_id: null,
    assessment: null,
    relevance: null,
    significance: null,
    evaluated_at: null,
    status: "screened",
    error: null,
    triage: r.triage,
    discovery: r.discovery ?? null,
    profile_hash: r.profileHash ?? null,
  }));
  const { error } = await db().from("evaluations").upsert(payload, { onConflict: "user_id,publication_id" });
  // Before migration 0006 there is no triage column: skip storing the verdicts
  // (those records are screened again next run) rather than fail the run.
  if (error && !isSchemaMissing(error)) throw error;
}

/**
 * Record a result, but only onto the pending row this run owns. The topic is
 * the one the AI chose; the topic the record was retrieved for is kept when
 * the AI's answer did not name one of the user's topics.
 */
export async function saveEvaluation(
  userId: string,
  publicationId: string,
  runId: string,
  outcome: EvaluationOutcome,
): Promise<void> {
  const patch = outcome.ok
    ? {
        status: "done",
        assessment: outcome.assessment,
        relevance: outcome.assessment.relevance.score,
        significance: outcome.assessment.significance?.level ?? null,
        evaluated_at: outcome.assessment.evaluatedAt,
        error: null,
        ...(outcome.assessment.topicId ? { topic_id: outcome.assessment.topicId } : {}),
      }
    : { status: "failed", error: outcome.kind ? `${outcome.kind}: ${outcome.reason}` : outcome.reason };
  const { error } = await db()
    .from("evaluations")
    .update(patch)
    .eq("user_id", userId)
    .eq("publication_id", publicationId)
    .eq("run_id", runId)
    .eq("status", "pending");
  if (error) throw error;
}

/** Pending evaluations in a run, with the batch request id each was sent under. */
export async function pendingEvaluations(
  runId: string,
): Promise<{ userId: string; publicationId: string; customId: string | null }[]> {
  const { data, error } = await db()
    .from("evaluations")
    .select("user_id, publication_id, custom_id")
    .eq("run_id", runId)
    .eq("status", "pending");
  if (error) throw error;
  return (data ?? []).map((r) => ({
    userId: r.user_id as string,
    publicationId: r.publication_id as string,
    customId: r.custom_id as string | null,
  }));
}

/** Every evaluation a run produced, for its completion counts. */
export async function runEvaluations(
  runId: string,
): Promise<
  { publicationId: string; topicId: string | null; status: string; assessment: AiAssessment | null; error: string | null }[]
> {
  const { data, error } = await db()
    .from("evaluations")
    .select("publication_id, topic_id, status, assessment, error")
    .eq("run_id", runId);
  if (error) throw error;
  return (data ?? []).map((r) => ({
    publicationId: r.publication_id as string,
    topicId: r.topic_id as string | null,
    status: r.status as string,
    assessment: r.assessment as AiAssessment | null,
    error: (r.error as string | null) ?? null,
  }));
}

interface EvaluationJoinRow {
  discovery?: string | null;
  run_id: string | null;
  topic_id: string | null;
  evaluated_at: string | null;
  created_at: string;
  assessment: AiAssessment;
  publications: PublicationRow;
}

const ITEM_COLUMNS = "run_id, topic_id, evaluated_at, created_at, assessment, discovery, publications!inner(*)";
const LEGACY_ITEM_COLUMNS = "run_id, topic_id, evaluated_at, created_at, assessment, publications!inner(*)";

function toItems(rows: unknown[] | null): EvaluatedItem[] {
  return ((rows ?? []) as EvaluationJoinRow[]).map((r) => ({
    publication: fromRow(r.publications),
    assessment: r.assessment,
    runId: r.run_id,
    topicId: r.topic_id,
    evaluatedAt: r.evaluated_at ?? r.created_at,
    discovery: r.discovery === "initial" || r.discovery === "monitoring" ? r.discovery : null,
  }));
}

/**
 * Completed assessments for a user, newest first. `minRelevance` filters on
 * the indexed relevance column; `maxRelevance` selects what was ruled out.
 */
export async function recentItems(
  userId: string,
  opts: { since?: Date; minRelevance?: number; maxRelevance?: number; limit?: number } = {},
): Promise<EvaluatedItem[]> {
  const run = async (columns: string) => {
    let query = db()
      .from("evaluations")
      .select(columns)
      .eq("user_id", userId)
      .eq("status", "done")
      .order("evaluated_at", { ascending: false })
      .limit(opts.limit ?? 300);
    if (opts.since) query = query.gte("evaluated_at", opts.since.toISOString());
    if (opts.minRelevance !== undefined) query = query.gte("relevance", opts.minRelevance);
    if (opts.maxRelevance !== undefined) query = query.lt("relevance", opts.maxRelevance);
    return query;
  };
  let { data, error } = await run(ITEM_COLUMNS);
  if (error && isSchemaMissing(error)) ({ data, error } = await run(LEGACY_ITEM_COLUMNS));
  if (error) throw error;
  return toItems(data);
}

/** Completed assessments for specific publications. */
export async function itemsByIds(
  userId: string,
  publicationIds: string[],
): Promise<EvaluatedItem[]> {
  if (!publicationIds.length) return [];
  const run = (columns: string) =>
    db()
      .from("evaluations")
      .select(columns)
      .eq("user_id", userId)
      .eq("status", "done")
      .in("publication_id", publicationIds);
  let { data, error } = await run(ITEM_COLUMNS);
  if (error && isSchemaMissing(error)) ({ data, error } = await run(LEGACY_ITEM_COLUMNS));
  if (error) throw error;
  return toItems(data);
}

export async function countDoneEvaluations(runId: string): Promise<number> {
  const { count, error } = await db()
    .from("evaluations")
    .select("*", { count: "exact", head: true })
    .eq("run_id", runId)
    .in("status", ["done", "failed"]);
  if (error) throw error;
  return count ?? 0;
}

/**
 * Atomically mark developments as alerted. Returns the ids this call claimed,
 * so overlapping runs cannot send the same alert twice.
 */
export async function claimAlerts(userId: string, publicationIds: string[]): Promise<string[]> {
  if (!publicationIds.length) return [];
  const { data, error } = await db()
    .from("evaluations")
    .update({ alerted_at: new Date().toISOString() })
    .eq("user_id", userId)
    .in("publication_id", publicationIds)
    .is("alerted_at", null)
    .select("publication_id");
  if (error) throw error;
  return (data ?? []).map((r) => r.publication_id as string);
}

export async function releaseAlerts(userId: string, publicationIds: string[]): Promise<void> {
  if (!publicationIds.length) return;
  const { error } = await db()
    .from("evaluations")
    .update({ alerted_at: null })
    .eq("user_id", userId)
    .in("publication_id", publicationIds);
  if (error) throw error;
}

// --------------------------------------------------------- item state

export interface LibraryEntry {
  publicationId: string;
  saved: boolean;
  readingStatus: ReadingStatus | null;
  notes: string;
  viewedAt: string | null;
  updatedAt: string;
}

export interface ItemState {
  savedIds: string[];
  dismissedIds: string[];
  /** Per-paper library state for saved, viewed or annotated papers. */
  library: LibraryEntry[];
  /**
   * False until migration 0004 has run: reading status, notes and history
   * cannot be stored yet, and the UI says so instead of failing.
   */
  libraryReady: boolean;
}

/** Postgres "undefined column": the 0004 migration has not been applied. */
const isMissingColumn = (error: { code?: string } | null) => error?.code === "42703";

const READING = new Set(["to_read", "reading", "read"]);

export async function getItemState(userId: string): Promise<ItemState> {
  const full = await db()
    .from("item_state")
    .select("publication_id, saved, dismissed, reading_status, notes, viewed_at, updated_at")
    .eq("user_id", userId);
  let rows: Record<string, unknown>[];
  let libraryReady = true;
  if (full.error && isMissingColumn(full.error)) {
    libraryReady = false;
    const basic = await db()
      .from("item_state")
      .select("publication_id, saved, dismissed, updated_at")
      .eq("user_id", userId);
    if (basic.error) throw basic.error;
    rows = basic.data ?? [];
  } else {
    if (full.error) throw full.error;
    rows = full.data ?? [];
  }
  return {
    savedIds: rows.filter((r) => r.saved).map((r) => r.publication_id as string),
    dismissedIds: rows.filter((r) => r.dismissed).map((r) => r.publication_id as string),
    library: rows
      .filter((r) => r.saved || r.viewed_at || r.reading_status || r.notes)
      .map((r) => ({
        publicationId: r.publication_id as string,
        saved: Boolean(r.saved),
        readingStatus: READING.has(r.reading_status as string) ? (r.reading_status as ReadingStatus) : null,
        notes: typeof r.notes === "string" ? r.notes : "",
        viewedAt: (r.viewed_at as string | null) ?? null,
        updatedAt: r.updated_at as string,
      })),
    libraryReady,
  };
}

export interface ItemStatePatch {
  saved?: boolean;
  dismissed?: boolean;
  readingStatus?: ReadingStatus | null;
  notes?: string;
  viewedAt?: string;
}

/**
 * Update one paper's state. Library fields (status, notes, viewed) are
 * dropped with `libraryReady: false` when migration 0004 has not run, so
 * saving and dismissing keep working either way.
 */
export async function setItemState(
  userId: string,
  publicationId: string,
  patch: ItemStatePatch,
): Promise<{ libraryReady: boolean }> {
  const { data: existing, error: readError } = await db()
    .from("item_state")
    .select("saved, dismissed")
    .eq("user_id", userId)
    .eq("publication_id", publicationId)
    .maybeSingle();
  if (readError) throw readError;
  const base = {
    user_id: userId,
    publication_id: publicationId,
    saved: patch.saved ?? existing?.saved ?? false,
    dismissed: patch.dismissed ?? existing?.dismissed ?? false,
    updated_at: new Date().toISOString(),
  };
  const library: Record<string, unknown> = {};
  if (patch.readingStatus !== undefined) library.reading_status = patch.readingStatus;
  if (patch.notes !== undefined) library.notes = patch.notes;
  if (patch.viewedAt !== undefined) library.viewed_at = patch.viewedAt;

  const { error } = await db()
    .from("item_state")
    .upsert({ ...base, ...library }, { onConflict: "user_id,publication_id" });
  if (!error) return { libraryReady: true };
  if (!isMissingColumn(error)) throw error;
  const { error: retry } = await db().from("item_state").upsert(base, { onConflict: "user_id,publication_id" });
  if (retry) throw retry;
  return { libraryReady: false };
}

// ------------------------------------------------- on-demand assessments

/**
 * Store an assessment made outside a monitoring run, when a student asks
 * PaperPuffin to explain a paper they found by search. It replaces any
 * earlier assessment of the same paper for this user.
 */
export async function saveDirectAssessment(
  userId: string,
  publicationId: string,
  topicId: string | null,
  assessment: AiAssessment,
): Promise<void> {
  const { error } = await db()
    .from("evaluations")
    .upsert(
      {
        user_id: userId,
        publication_id: publicationId,
        run_id: null,
        topic_id: assessment.topicId ?? topicId,
        prefilter_score: 0,
        custom_id: null,
        assessment,
        relevance: assessment.relevance.score,
        significance: assessment.significance?.level ?? null,
        evaluated_at: assessment.evaluatedAt,
        status: "done",
        error: null,
        created_at: new Date().toISOString(),
      },
      { onConflict: "user_id,publication_id" },
    );
  if (error) throw error;
}

/** On-demand assessments made since `since`, for the per-day limit. */
export async function countDirectAssessments(userId: string, since: Date): Promise<number> {
  const { count, error } = await db()
    .from("evaluations")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("run_id", null)
    .gte("created_at", since.toISOString());
  if (error) throw error;
  return count ?? 0;
}

/** Attach a generated study guide to the stored assessment. */
export async function saveGuide(userId: string, publicationId: string, guide: PaperGuide): Promise<boolean> {
  const { data, error } = await db()
    .from("evaluations")
    .select("assessment")
    .eq("user_id", userId)
    .eq("publication_id", publicationId)
    .eq("status", "done")
    .maybeSingle();
  if (error) throw error;
  if (!data?.assessment) return false;
  const assessment = data.assessment as AiAssessment;
  const next: AiAssessment = { ...assessment, guides: { ...(assessment.guides ?? {}), [guide.level]: guide } };
  const { error: writeError } = await db()
    .from("evaluations")
    .update({ assessment: next })
    .eq("user_id", userId)
    .eq("publication_id", publicationId);
  if (writeError) throw writeError;
  return true;
}

export async function recordFeedbackEvent(
  userId: string,
  publicationId: string,
  action: FeedbackAction,
): Promise<void> {
  const { error } = await db()
    .from("feedback")
    .insert({ user_id: userId, publication_id: publicationId, action });
  if (error) throw error;
}

export async function feedbackCount(userId: string): Promise<number> {
  const { count, error } = await db()
    .from("feedback")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId);
  if (error) throw error;
  return count ?? 0;
}
