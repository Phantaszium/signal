import "server-only";

/**
 * Datasets and research software on Zenodo.
 *
 * https://developers.zenodo.org/#records — free, no key; ~60 requests a
 * minute for unauthenticated clients. Searched per angle over titles and
 * descriptions, restricted to dataset and software records created in the
 * window. Failures never throw; an angle that fails is reported.
 */

import { zenodoQuery, type SearchAngle } from "@/lib/discovery/angles";
import type { Publication } from "@/lib/types";
import { collapseWhitespace, fetchWithDeadline, runAngles, teaser, type AngleSourceResult } from "./http";

const API = "https://zenodo.org/api/records";

export interface ZenodoRecord {
  id: number;
  doi?: string;
  created?: string;
  links?: { self_html?: string };
  metadata?: {
    title?: string;
    description?: string;
    publication_date?: string;
    resource_type?: { type?: string; title?: string };
    creators?: { name?: string; affiliation?: string }[];
    keywords?: string[];
    version?: string;
  };
}

const stripHtml = (s: string | undefined) => collapseWhitespace((s ?? "").replace(/<[^>]+>/g, " "));

export function mapZenodo(r: ZenodoRecord): Publication | null {
  const m = r.metadata;
  if (!r.id || !m?.title) return null;
  const type = m.resource_type?.type;
  if (type !== "dataset" && type !== "software") return null;
  const description = stripHtml(m.description).slice(0, 4000);
  const created = r.created?.slice(0, 10);
  const label = type === "dataset" ? "Dataset" : `Software${m.version ? ` (version ${m.version})` : ""}`;
  return {
    id: `zenodo-${r.id}`,
    title: collapseWhitespace(m.title),
    source: "Zenodo",
    publishedAt: m.publication_date ?? created ?? new Date().toISOString().slice(0, 10),
    firstAvailableAt: created,
    type: "journal",
    kind: type === "dataset" ? "dataset" : "software",
    authors: (m.creators ?? []).map((c) => collapseWhitespace(c.name)).filter(Boolean).slice(0, 12),
    summary: teaser(description, m.title),
    abstract: `${label} deposited on Zenodo.\n${description || "No description provided."}`,
    tags: (m.keywords ?? []).slice(0, 6),
    organizations: [
      ...new Set((m.creators ?? []).map((c) => collapseWhitespace(c.affiliation)).filter(Boolean)),
    ].slice(0, 4),
    origin: "zenodo",
    url: r.links?.self_html ?? `https://zenodo.org/records/${r.id}`,
    doi: r.doi,
  };
}

export async function searchZenodoAngles(
  angles: SearchAngle[],
  opts: { from: string; to: string; deadline: number; perAngle: number },
): Promise<AngleSourceResult | null> {
  // Exploratory angles are too loose for a repository of everything.
  const targeted = angles.filter((a) => a.kind !== "exploratory");
  return runAngles(
    "zenodo",
    targeted,
    async (angle) => {
      const params = new URLSearchParams({
        q: `${zenodoQuery(angle)} AND created:[${opts.from} TO ${opts.to}]`,
        size: String(opts.perAngle),
        sort: "mostrecent",
      });
      params.append("type", "dataset");
      params.append("type", "software");
      const res = await fetchWithDeadline(`${API}?${params}`, opts.deadline, 12_000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { hits?: { total?: number; hits?: ZenodoRecord[] } };
      const hits = json.hits?.hits ?? [];
      return {
        publications: hits.map(mapZenodo).filter((p): p is Publication => p !== null),
        count: json.hits?.total ?? hits.length,
      };
    },
    2,
  );
}
