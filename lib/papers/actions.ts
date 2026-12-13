"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { evaluateNow } from "@/lib/ai/evaluate";
import { generateGuide } from "@/lib/ai/student";
import { averageCost, SPENDING_LIMIT_MESSAGE, withinOnDemandBudget } from "@/lib/ai/usage";
import { ESTIMATE } from "@/lib/monitoring/cost";
import type { AiErrorKind } from "@/lib/ai/failures";
import { track } from "@/lib/analytics";
import { requireReadyAccount } from "@/lib/auth/session";
import { listTopics } from "@/lib/db/topics";
import {
  countDirectAssessments,
  itemsByIds,
  publicationsByIds,
  saveDirectAssessment,
  saveGuide,
  setItemState,
  upsertPublications,
} from "@/lib/db/evaluations";
import { lookupPaper, searchLiterature, type SearchHit } from "@/lib/ingestion/europepmc";
import { fetchPubMedRecord } from "@/lib/ingestion/pubmed";
import type { PaperGuide, Publication } from "@/lib/types";

/** On-demand "Explain this paper" assessments per user per day: the cost guard. */
const DAILY_EXPLAIN_LIMIT = Number(process.env.PAPERPUFFIN_DAILY_EXPLAINS) || 25;

type Result<T = undefined> = { ok: true; value: T } | { ok: false; error: string };

// ------------------------------------------------------------------ search

const searchSchema = z.object({
  query: z.string().trim().min(1).max(400),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  type: z.enum(["all", "journal", "preprint"]).default("all"),
  openAccessOnly: z.boolean().default(false),
  journal: z.string().max(200).optional(),
  sort: z.enum(["relevance", "date"]).default("relevance"),
  cursor: z.string().max(500).optional(),
});

export interface SearchPage {
  hits: SearchHit[];
  total: number;
  nextCursor: string | null;
  /** Results come from PubMed alone because Europe PMC is unavailable. */
  fallback?: "pubmed";
}

/** Live search of PubMed, PubMed Central and preprints via Europe PMC. */
export async function searchAction(input: unknown): Promise<Result<SearchPage>> {
  const account = await requireReadyAccount();
  const parsed = searchSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Enter something to search for." };
  const { query, cursor, ...filters } = parsed.data;
  const result = await searchLiterature(query, filters, { cursor });
  // The query text is never recorded: only that a search happened.
  if (!cursor) {
    await track(account.id, "search", {
      ok: result.ok,
      results: result.ok ? result.total : null,
      ...(result.ok && result.fallback ? { fallback: result.fallback } : {}),
    });
  }
  if (!result.ok) return { ok: false, error: result.reason };
  return { ok: true, value: { hits: result.hits, total: result.total, nextCursor: result.nextCursor, fallback: result.fallback } };
}

// ----------------------------------------------------------- resolve a paper

const paperRef = z.object({
  id: z.string().min(3).max(300),
  doi: z.string().max(200).optional(),
});

/**
 * Load a paper by id, from the database or, for a search result not stored
 * yet, from Europe PMC. Metadata always comes from the source, never from
 * the browser, because publication rows are shared by every user.
 */
async function resolvePublication(ref: z.infer<typeof paperRef>): Promise<Publication | null> {
  const [stored] = await publicationsByIds([ref.id]);
  if (stored) return stored;
  const pmid = ref.id.match(/^pmid-(\d+)$/)?.[1];
  const ppr = ref.id.match(/^ppr-(.+)$/)?.[1];
  const other = ref.id.match(/^epmc-([A-Z]+)-(.+)$/);
  if (pmid) {
    // Europe PMC first (it knows open access); PubMed when Europe PMC is down.
    const pub = (await lookupPaper({ pmid }))?.publication ?? (await fetchPubMedRecord(pmid));
    if (!pub || pub.id !== ref.id) return null;
    await upsertPublications([pub]);
    return pub;
  }
  const hit = ppr
    ? await lookupPaper({ source: "PPR", extId: ppr })
    : other
      ? await lookupPaper({ source: other[1], extId: other[2] })
      : ref.doi
        ? await lookupPaper({ doi: ref.doi })
        : null;
  if (!hit || hit.publication.id !== ref.id) return null;
  await upsertPublications([hit.publication]);
  return hit.publication;
}

// ------------------------------------------------------------ library state

/** Save or unsave any paper, including one found by search and not yet explained. */
export async function toggleSaveAction(input: unknown, saved: boolean): Promise<Result<{ saved: boolean }>> {
  const account = await requireReadyAccount();
  const ref = paperRef.safeParse(input);
  if (!ref.success) return { ok: false, error: "Unknown paper." };
  const pub = await resolvePublication(ref.data);
  if (!pub) return { ok: false, error: "That paper could not be found at its source." };
  await setItemState(account.id, pub.id, {
    saved,
    ...(saved ? { readingStatus: "to_read" as const } : {}),
  });
  await track(account.id, "paper_saved", { saved, from: "library", kind: pub.kind ?? pub.type });
  revalidatePath("/", "layout");
  return { ok: true, value: { saved } };
}

const libraryPatch = z.object({
  readingStatus: z.enum(["to_read", "reading", "read"]).nullable().optional(),
  notes: z.string().max(10_000).optional(),
});

/** Reading status and personal notes. */
export async function updateLibraryAction(
  publicationId: string,
  input: unknown,
): Promise<Result<{ libraryReady: boolean }>> {
  const account = await requireReadyAccount();
  const parsed = libraryPatch.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Notes are limited to 10,000 characters." };
  const [pub] = await publicationsByIds([String(publicationId)]);
  if (!pub) return { ok: false, error: "Unknown paper." };
  const result = await setItemState(account.id, pub.id, parsed.data);
  revalidatePath("/", "layout");
  return { ok: true, value: result };
}

/** Record that the student opened a paper, for Continue Reading. */
export async function markViewedAction(publicationId: string): Promise<void> {
  const account = await requireReadyAccount();
  const [pub] = await publicationsByIds([String(publicationId)]);
  if (!pub) return;
  await setItemState(account.id, pub.id, { viewedAt: new Date().toISOString() });
  const [item] = await itemsByIds(account.id, [pub.id]);
  await track(account.id, "paper_opened", {
    kind: pub.kind ?? pub.type,
    recommended: Boolean(item),
    discovery: item?.discovery ?? null,
  });
}

// ------------------------------------------------------- AI explanations

/**
 * "Explain this paper": assess a paper found by search against the
 * student's topics and profile, exactly as monitoring would, and store it.
 */
export async function explainPaperAction(input: unknown): Promise<Result<{ id: string }>> {
  const account = await requireReadyAccount();
  const ref = paperRef.safeParse(input);
  if (!ref.success) return { ok: false, error: "Unknown paper." };

  const [existing] = await itemsByIds(account.id, [ref.data.id]);
  if (existing) return { ok: true, value: { id: existing.publication.id } };

  const used = await countDirectAssessments(account.id, new Date(Date.now() - 86_400_000));
  if (used >= DAILY_EXPLAIN_LIMIT && !account.isAdmin) {
    return {
      ok: false,
      error: `You've reached today's limit of ${DAILY_EXPLAIN_LIMIT} explained papers. Your saved papers are still in My Library.`,
    };
  }

  const pub = await resolvePublication(ref.data);
  if (!pub) return { ok: false, error: "That paper could not be found at its source." };
  const topics = (await listTopics(account.id)).filter((t) => t.active);
  if (!topics.length) return { ok: false, error: "Follow at least one research topic first." };
  const estimate = await averageCost("assessment", false, ESTIMATE.assessmentDirect);
  const outcome = await withinOnDemandBudget({ workflow: "explain", stage: "assessment", userId: account.id }, estimate, account.isAdmin, () =>
    evaluateNow(topics, pub, account.student, { workflow: "explain", userId: account.id }),
  );
  if (!outcome) return { ok: false, error: SPENDING_LIMIT_MESSAGE };
  await track(account.id, "explain_requested", {
    ok: outcome.ok,
    relevance: outcome.ok ? outcome.assessment.relevance.score : null,
    failure: outcome.ok ? null : (outcome.kind ?? null),
  });
  if (!outcome.ok) return { ok: false, error: explainFailure(outcome.kind) };
  await saveDirectAssessment(account.id, pub.id, topics[0].id, outcome.assessment);
  revalidatePath("/", "layout");
  return { ok: true, value: { id: pub.id } };
}

/** What a person is told when an explanation fails, by kind of failure. */
function explainFailure(kind: AiErrorKind | undefined): string {
  switch (kind) {
    case "declined":
      return "The AI service's safety checks declined to assess this paper, so PaperPuffin can't explain it automatically. You can still read it at its source.";
    case "no_credit":
    case "auth":
      return "PaperPuffin's AI service is temporarily unavailable. Try again later.";
    case "rate_limited":
    case "overloaded":
    case "network":
      return "The AI service is busy right now. Try again in a few minutes.";
    case "malformed":
      return "PaperPuffin couldn't read the AI service's answer for this paper. Try again shortly.";
    default:
      return "PaperPuffin couldn't explain this paper right now. Try again shortly.";
  }
}

/** A study guide at one explanation level, generated once and then cached. */
export async function generateGuideAction(
  publicationId: string,
  level: unknown,
): Promise<Result<PaperGuide>> {
  const account = await requireReadyAccount();
  const parsedLevel = z.enum(["beginner", "intermediate", "advanced"]).safeParse(level);
  if (!parsedLevel.success) return { ok: false, error: "Unknown explanation level." };
  const [item] = await itemsByIds(account.id, [String(publicationId)]);
  if (!item) return { ok: false, error: "Ask PaperPuffin to explain this paper first." };
  const cached = item.assessment.guides?.[parsedLevel.data];
  await track(account.id, "guide_requested", { level: parsedLevel.data, cached: Boolean(cached) });
  if (cached) return { ok: true, value: cached };

  const topics = (await listTopics(account.id)).filter((t) => t.active);
  const result = await withinOnDemandBudget(
    { workflow: "guide", userId: account.id, publicationId: item.publication.id },
    ESTIMATE.guide,
    account.isAdmin,
    () => generateGuide(item.publication, parsedLevel.data, { topics, student: account.student, userId: account.id }),
  );
  if (!result) return { ok: false, error: SPENDING_LIMIT_MESSAGE };
  if (!result.ok) return { ok: false, error: result.reason };
  await saveGuide(account.id, item.publication.id, result.value);
  return { ok: true, value: result.value };
}
