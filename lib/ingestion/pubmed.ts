import "server-only";

/**
 * PubMed / NCBI E-utilities ingestion.
 *
 * No API key is required; a key (NCBI_API_KEY) only raises the rate limit.
 * Every failure path returns null so one slow source never sinks a briefing.
 */

import { pubmedQuery, type SearchAngle } from "@/lib/discovery/angles";
import { kindFromPubmedTypes } from "@/lib/discovery/kinds";
import {
  fetchWithDeadline,
  logSourceFailure,
  type AngleSourceResult,
  type QueryTerms,
  type SourceResult,
} from "@/lib/ingestion/http";
import type { Publication } from "@/lib/types";

const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

/**
 * Turn a topic into a PubMed boolean query over an entry-date window. Terms
 * are ORed: a record needs only one of them, and the AI judges the rest.
 */
export function buildQuery(profile: QueryTerms, from: string, to: string): string {
  const terms = [
    ...profile.keywords,
    ...(profile.synonyms ?? []),
    ...profile.genes.slice(0, 5),
    ...(profile.organisms ?? []),
    ...profile.diseases.slice(0, 3),
  ]
    .map((t) => `"${t.replace(/"/g, "")}"[Title/Abstract]`)
    .join(" OR ");
  const day = (iso: string) => iso.replace(/-/g, "/");
  return `(${terms}) AND ("${day(from)}"[EDAT] : "${day(to)}"[EDAT])`;
}

/**
 * Append NCBI credentials and identification.
 *
 * Both are read server-side only (this module is `server-only`), so the key is
 * never exposed to the browser. NCBI asks API consumers to identify themselves
 * with tool/email; on shared serverless IPs that identification measurably
 * reduces the chance of being rate-limited.
 */
function withKey(url: string): string {
  const key = process.env.NCBI_API_KEY;
  const email = process.env.NCBI_TOOL_EMAIL;
  let out = `${url}&tool=signal`;
  if (key) out += `&api_key=${encodeURIComponent(key)}`;
  if (email) out += `&email=${encodeURIComponent(email)}`;
  return out;
}

interface ESummaryRecord {
  uid: string;
  title?: string;
  source?: string;
  pubdate?: string;
  sortpubdate?: string;
  authors?: { name: string }[];
  articleids?: { idtype: string; value: string }[];
  pubtype?: string[];
  history?: { pubstatus: string; date: string }[];
}

function classifyType(pubtypes: string[] = []): Publication["type"] {
  const joined = pubtypes.join(" ").toLowerCase();
  if (joined.includes("preprint")) return "preprint";
  if (joined.includes("clinical trial") || joined.includes("randomized")) return "trial";
  return "journal";
}

const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Some records repeat the title as the first abstract paragraph. */
function stripLeadingTitle(abstract: string, title: string): string {
  if (!abstract || title.length < 20) return abstract;
  return abstract
    .replace(new RegExp(`^${escapeRegExp(title)}\\.?\\s*`, "i"), "")
    .trim();
}

function toIsoDate(pubdate?: string): string {
  if (!pubdate) return new Date().toISOString().slice(0, 10);
  const parsed = new Date(pubdate);
  if (Number.isNaN(parsed.getTime())) return new Date().toISOString().slice(0, 10);
  return parsed.toISOString().slice(0, 10);
}

/**
 * Sections that mark the end of the abstract body in efetch text output.
 * Everything from here on (copyright, DOI, conflict-of-interest statements) is
 * metadata. This matters: COI statements name dozens of pharma companies, and
 * letting them into the abstract produces false watchlist matches.
 */
const ABSTRACT_TERMINATOR =
  /^(©|Copyright|DOI:|PMID:|PMCID:|Conflict of interest|Competing interest|Comment in|Comment on|Erratum|Update of|Publisher:|Funding:)/i;

/** Author lists and affiliation blocks, which sit above the abstract body. */
function isFrontMatter(paragraph: string): boolean {
  if (/^Author information/i.test(paragraph)) return true;
  if (/^\(\d+\)/.test(paragraph)) return true; // affiliation block
  const commas = paragraph.match(/,/g)?.length ?? 0;
  return /\(\d+\)/.test(paragraph) && commas > 3; // "Smith J(1), Doe A(2), ..."
}

/** Extract just the abstract body from one efetch text record. */
function extractAbstract(record: string): string {
  const paragraphs = record.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim());
  const body: string[] = [];
  // Skip the leading citation line; stop at the first metadata section.
  for (const paragraph of paragraphs.slice(1)) {
    if (ABSTRACT_TERMINATOR.test(paragraph)) break;
    if (isFrontMatter(paragraph)) continue;
    if (paragraph.length < 200) continue; // title and short notes
    body.push(paragraph);
  }
  return body.join(" ").trim();
}

/** Fetch abstracts in one efetch call, keyed by PMID. */
async function fetchAbstracts(
  ids: string[],
  deadline: number,
): Promise<Record<string, string>> {
  // efetch accepts long id lists; the text response is what we parse below.
  const out: Record<string, string> = {};
  try {
    const url = withKey(
      `${EUTILS}/efetch.fcgi?db=pubmed&id=${ids.join(",")}&rettype=abstract&retmode=text`,
    );
    const res = await ncbi(url, deadline);
    if (!res.ok) return out;
    const text = await res.text();
    // efetch text mode numbers each record: "1. Journal. 2026 ..."
    for (const record of text.split(/\n(?=\d+\.\s)/)) {
      const pmid = record.match(/PMID:\s*(\d+)/)?.[1];
      if (!pmid) continue;
      const body = extractAbstract(record);
      if (body) out[pmid] = body;
    }
  } catch {
    // Abstracts are optional; ranking degrades gracefully without them.
  }
  return out;
}

/** Map esummary records (with abstracts) to publications, in id order. */
function toPublications(ids: string[], sumJson: { result?: Record<string, ESummaryRecord> }, abstracts: Record<string, string>): Publication[] {
  return ids
    .map((id) => sumJson?.result?.[id])
    .filter((r): r is ESummaryRecord => Boolean(r?.title))
    .map((r) => {
      const title = r.title!.replace(/\.$/, "");
      const abstract = stripLeadingTitle(abstracts[r.uid] ?? "", title);
      const doi = r.articleids?.find((a) => a.idtype === "doi")?.value;
      const entrez = r.history?.find((h) => h.pubstatus === "entrez")?.date;
      return {
        id: `pmid-${r.uid}`,
        title,
        source: r.source ?? "PubMed",
        publishedAt: toIsoDate(r.sortpubdate ?? r.pubdate),
        // The entry date is when the record became searchable: the best
        // "first available" date PubMed gives.
        firstAvailableAt: entrez ? toIsoDate(entrez) : undefined,
        type: classifyType(r.pubtype),
        kind: kindFromPubmedTypes(r.pubtype),
        authors: (r.authors ?? []).map((a) => a.name).slice(0, 12),
        summary: abstract ? `${abstract.slice(0, 220).trim()}…` : title,
        abstract,
        tags: [],
        organizations: [],
        origin: "pubmed" as const,
        url: `https://pubmed.ncbi.nlm.nih.gov/${r.uid}/`,
        doi,
      };
    });
}

/** esummary + efetch for a list of PMIDs, in chunks. Null if summaries could not be read. */
async function fetchDetails(ids: string[], deadline: number): Promise<Publication[] | null> {
  const out: Publication[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const sumRes = await ncbi(
      withKey(`${EUTILS}/esummary.fcgi?db=pubmed&id=${chunk.join(",")}&retmode=json`),
      deadline,
    );
    if (!sumRes.ok) {
      logSourceFailure("pubmed", `esummary HTTP ${sumRes.status}`);
      return out.length ? out : null;
    }
    const sumJson = await sumRes.json();
    const abstracts = await fetchAbstracts(chunk, deadline);
    out.push(...toPublications(chunk, sumJson, abstracts));
  }
  return out;
}

/**
 * NCBI allows 3 requests a second per IP without a key and 10 with one.
 * Every request in this process waits for its own slot, so accounts and
 * angles searched in parallel still stay under the limit together.
 */
let nextNcbiSlot = 0;
async function ncbiSlot(): Promise<void> {
  const gap = process.env.NCBI_API_KEY ? 110 : 350;
  const now = Date.now();
  const at = Math.max(now, nextNcbiSlot);
  nextNcbiSlot = at + gap;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/** fetch() for an NCBI E-utilities URL, rate limited. */
async function ncbi(url: string, deadline: number): Promise<Response> {
  await ncbiSlot();
  return fetchWithDeadline(url, deadline);
}

export async function fetchPubMed(
  profile: QueryTerms,
  opts: { from: string; to: string; deadline: number; limit?: number; sort?: "date" | "relevance" },
): Promise<SourceResult | null> {
  const { from, to, deadline, limit = 120, sort = "date" } = opts;
  try {
    const query = encodeURIComponent(buildQuery(profile, from, to));
    const searchUrl = withKey(
      `${EUTILS}/esearch.fcgi?db=pubmed&term=${query}&retmax=${limit}&sort=${sort}&retmode=json`,
    );
    const searchRes = await ncbi(searchUrl, deadline);
    if (!searchRes.ok) {
      logSourceFailure("pubmed", `esearch HTTP ${searchRes.status}`);
      return null;
    }
    const searchJson = await searchRes.json();
    const ids: string[] = searchJson?.esearchresult?.idlist ?? [];
    const scanned = Number(searchJson?.esearchresult?.count ?? ids.length);
    if (!ids.length) return { publications: [], scanned };
    const publications = await fetchDetails(ids, deadline);
    if (!publications) return null;
    const complete = scanned <= ids.length;
    return {
      publications,
      scanned,
      complete,
      note: complete ? undefined : `Read the newest ${ids.length} of ${scanned} matching records.`,
    };
  } catch (error) {
    logSourceFailure("pubmed", error);
    return null;
  }
}

/**
 * Search PubMed once per angle, then read the union of the results. Angles
 * run one after another to stay inside NCBI's rate limit. An angle that
 * fails is reported; the others still count.
 */
export async function searchPubMedAngles(
  angles: SearchAngle[],
  opts: {
    from: string;
    to: string;
    deadline: number;
    perAngle: number;
    exploratoryLimit: number;
    max: number;
    /** "date" reads the newest matches (default); "relevance" PubMed's best match. */
    sort?: "date" | "relevance";
  },
): Promise<AngleSourceResult | null> {
  const perAngle: AngleSourceResult["perAngle"] = {};
  const order: string[] = [];
  const byId = new Map<string, Set<string>>();
  let anyOk = false;
  let complete = true;
  for (const angle of angles) {
    const limit = angle.kind === "exploratory" ? opts.exploratoryLimit : opts.perAngle;
    try {
      const term = encodeURIComponent(pubmedQuery(angle, opts.from, opts.to));
      const res = await ncbi(
        withKey(`${EUTILS}/esearch.fcgi?db=pubmed&term=${term}&retmax=${limit}&sort=${opts.sort ?? "date"}&retmode=json`),
        opts.deadline,
      );
      if (!res.ok) throw new Error(`esearch HTTP ${res.status}`);
      const json = await res.json();
      const ids: string[] = json?.esearchresult?.idlist ?? [];
      const count = Number(json?.esearchresult?.count ?? ids.length);
      perAngle[angle.id] = { count, read: ids.length, failed: false };
      if (count > ids.length) complete = false;
      anyOk = true;
      for (const id of ids) {
        if (!byId.has(id)) {
          byId.set(id, new Set());
          order.push(id);
        }
        byId.get(id)!.add(angle.id);
      }
    } catch (error) {
      logSourceFailure(`pubmed:${angle.id}`, error);
      perAngle[angle.id] = { count: 0, read: 0, failed: true };
      complete = false;
    }
  }
  if (!anyOk) return null;
  const ids = order.slice(0, opts.max);
  if (ids.length < order.length) complete = false;
  try {
    const publications = ids.length ? await fetchDetails(ids, opts.deadline) : [];
    if (!publications) return null;
    const scanned = Object.values(perAngle).reduce((n, a) => n + a.count, 0);
    return {
      publications,
      scanned,
      complete,
      angleIds: new Map(publications.map((p) => [p.id, [...(byId.get(p.id.slice(5)) ?? [])]])),
      perAngle,
      note: complete ? undefined : "Some angles matched more records than were read; the newest were read.",
    };
  } catch (error) {
    logSourceFailure("pubmed", error);
    return null;
  }
}

/** Discover-page filters the PubMed fallback can honour (preprint-only cannot be). */
export interface PubMedSearchFilters {
  from?: string;
  openAccessOnly?: boolean;
  journal?: string;
  sort?: "relevance" | "date";
}

/**
 * Free-text search of PubMed alone, used by the Discover page only when
 * Europe PMC is unavailable. `offset` pages through results. Null when
 * PubMed cannot be reached either.
 */
export async function searchPubMedText(
  text: string,
  f: PubMedSearchFilters,
  opts: { offset?: number; pageSize?: number } = {},
): Promise<{ publications: Publication[]; total: number; nextOffset: number | null } | null> {
  const q = text.trim();
  if (!q) return { publications: [], total: 0, nextOffset: null };
  const parts = [`(${q})`];
  if (f.openAccessOnly) parts.push("pubmed pmc open access[filter]");
  const journal = f.journal?.replace(/["\\[\]]/g, " ").replace(/\s+/g, " ").trim();
  if (journal) parts.push(`"${journal}"[ta]`);
  const offset = opts.offset ?? 0;
  const size = opts.pageSize ?? 20;
  const params = new URLSearchParams({
    db: "pubmed",
    term: parts.join(" AND "),
    retstart: String(offset),
    retmax: String(size),
    sort: f.sort === "date" ? "pub_date" : "relevance",
    retmode: "json",
  });
  if (f.from && /^\d{4}-\d{2}-\d{2}$/.test(f.from)) {
    params.set("datetype", "pdat");
    params.set("mindate", f.from.replaceAll("-", "/"));
    params.set("maxdate", "3000");
  }
  const deadline = Date.now() + 20_000;
  try {
    const res = await ncbi(withKey(`${EUTILS}/esearch.fcgi?${params}`), deadline);
    if (!res.ok) {
      logSourceFailure("pubmed-search", `esearch HTTP ${res.status}`);
      return null;
    }
    const json = await res.json();
    const ids: string[] = json?.esearchresult?.idlist ?? [];
    const total = Number(json?.esearchresult?.count ?? ids.length);
    if (!ids.length) return { publications: [], total, nextOffset: null };
    const publications = await fetchDetails(ids, deadline);
    if (!publications) return null;
    const next = offset + ids.length;
    return { publications, total, nextOffset: next < total ? next : null };
  } catch (error) {
    logSourceFailure("pubmed-search", error);
    return null;
  }
}

/** One PubMed record by PMID, for opening a fallback search result. */
export async function fetchPubMedRecord(pmid: string): Promise<Publication | null> {
  if (!/^\d+$/.test(pmid)) return null;
  try {
    const [pub] = (await fetchDetails([pmid], Date.now() + 15_000)) ?? [];
    return pub ?? null;
  } catch (error) {
    logSourceFailure("pubmed", error);
    return null;
  }
}
