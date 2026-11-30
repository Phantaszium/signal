import "server-only";

import { db } from "@/lib/supabase/admin";
import type { Publication } from "@/lib/types";

/**
 * Text embeddings for semantic ranking.
 *
 * Provider: Voyage AI (voyage-3.5-lite, 512 dimensions). Chosen because it
 * is strong on scientific and biomedical retrieval for its price ($0.02 per
 * million tokens, first 200M tokens free), needs no infrastructure, and is
 * fast enough to embed a run's few hundred records in one or two calls. See
 * docs/discovery-pipeline.md for the comparison with the alternatives.
 *
 * Publication embeddings are global: one row per publication and model in
 * publication_embeddings, shared by every user, so a record is embedded once
 * however many topics retrieve it. Topic embeddings are cached on the topic
 * with its search strategy.
 *
 * Without VOYAGE_API_KEY, or when the service fails, every function here
 * returns null and ranking falls back to lexical similarity.
 */

export const EMBEDDING_MODEL = process.env.SIGNAL_EMBEDDING_MODEL || "voyage-3.5-lite";
const DIMENSIONS = 512;
const API = "https://api.voyageai.com/v1/embeddings";
/** Voyage accepts up to 1000 inputs per request; smaller batches keep each call quick. */
const BATCH = 128;
/** Title plus the start of the abstract carries the claim; the tail adds tokens, not signal. */
const MAX_CHARS = 2400;

export function embeddingsEnabled(): boolean {
  return Boolean(process.env.VOYAGE_API_KEY);
}

export function publicationText(p: Pick<Publication, "title" | "abstract">): string {
  return `${p.title}\n${p.abstract ?? ""}`.slice(0, MAX_CHARS);
}

async function callVoyage(texts: string[], inputType: "query" | "document", deadline: number): Promise<number[][] | null> {
  const key = process.env.VOYAGE_API_KEY;
  if (!key || !texts.length) return null;
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const remaining = deadline - Date.now();
    if (remaining < 1500) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(20_000, remaining));
    try {
      const res = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          input: texts.slice(i, i + BATCH),
          model: EMBEDDING_MODEL,
          input_type: inputType,
          output_dimension: DIMENSIONS,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        console.warn(`[paperpuffin:embeddings] HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        return null;
      }
      const json = (await res.json()) as { data: { embedding: number[]; index: number }[] };
      const batch = [...json.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
      out.push(...batch);
    } catch (error) {
      console.warn(`[paperpuffin:embeddings] ${error instanceof Error ? error.message : error}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

/** Embed short query texts (a topic description, its angles). Not cached here. */
export async function embedQueries(texts: string[], deadline: number): Promise<number[][] | null> {
  return callVoyage(texts, "query", deadline);
}

const parseVector = (v: unknown): number[] | null => {
  if (Array.isArray(v)) return v as number[];
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as number[];
    } catch {
      return null;
    }
  }
  return null;
};

/**
 * Embeddings for these publications, from the shared cache where possible.
 * Missing ones are embedded and stored. Returns null when embeddings are
 * unavailable; a partial map when only some could be computed.
 */
export async function publicationEmbeddings(
  pubs: Publication[],
  deadline: number,
): Promise<Map<string, number[]> | null> {
  if (!embeddingsEnabled()) return null;
  const out = new Map<string, number[]>();
  const ids = [...new Set(pubs.map((p) => p.id))];
  try {
    for (let i = 0; i < ids.length; i += 300) {
      const { data, error } = await db()
        .from("publication_embeddings")
        .select("publication_id, embedding")
        .eq("model", EMBEDDING_MODEL)
        .in("publication_id", ids.slice(i, i + 300));
      if (error) throw error;
      for (const r of data ?? []) {
        const v = parseVector(r.embedding);
        if (v) out.set(r.publication_id as string, v);
      }
    }
  } catch (error) {
    // The cache is an optimisation: without it, embed everything.
    console.warn(`[paperpuffin:embeddings] cache read failed: ${error instanceof Error ? error.message : error}`);
  }

  const byId = new Map(pubs.map((p) => [p.id, p]));
  const missing = ids.filter((id) => !out.has(id)).map((id) => byId.get(id)!);
  if (!missing.length) return out;
  const vectors = await callVoyage(missing.map(publicationText), "document", deadline);
  if (!vectors) return out.size ? out : null;
  const rows = missing.map((p, i) => ({
    publication_id: p.id,
    model: EMBEDDING_MODEL,
    embedding: JSON.stringify(vectors[i]),
  }));
  missing.forEach((p, i) => out.set(p.id, vectors[i]));
  try {
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await db()
        .from("publication_embeddings")
        .upsert(rows.slice(i, i + 200), { onConflict: "publication_id,model", ignoreDuplicates: true });
      if (error) throw error;
    }
  } catch (error) {
    console.warn(`[paperpuffin:embeddings] cache write failed: ${error instanceof Error ? error.message : error}`);
  }
  return out;
}
