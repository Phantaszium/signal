import "server-only";

import type { SearchStrategy } from "@/lib/discovery/angles";
import { EMBEDDING_MODEL, embedQueries, embeddingsEnabled, publicationEmbeddings } from "@/lib/discovery/embeddings";
import {
  angleQueryText,
  cosine,
  rankRecord,
  tfidfSimilarities,
  topicQueryText,
  type HybridResult,
} from "@/lib/ranking/hybrid";
import type { MonitoringTopic, Publication } from "@/lib/types";

/**
 * Rank a run's retrieved records against each topic. Embeddings are fetched
 * in as few calls as possible: records once for the whole run (shared cache),
 * topic and angle texts once per topic version (cached on the strategy).
 */

export interface TopicEmbeddings {
  model: string;
  profileHash: string;
  description: number[];
  angles: Record<string, number[]>;
}

export type StrategyWithEmbeddings = SearchStrategy & { embeddings?: TopicEmbeddings };

/** Topic and angle embeddings, from the strategy's cache or freshly computed. Null when unavailable. */
export async function topicEmbeddings(
  topic: MonitoringTopic,
  strategy: StrategyWithEmbeddings,
  deadline: number,
): Promise<{ embeddings: TopicEmbeddings | null; computed: boolean }> {
  const cached = strategy.embeddings;
  const angleIds = strategy.angles.map((a) => a.id);
  if (
    cached &&
    cached.model === EMBEDDING_MODEL &&
    cached.profileHash === strategy.profileHash &&
    angleIds.every((id) => cached.angles[id])
  ) {
    return { embeddings: cached, computed: false };
  }
  if (!embeddingsEnabled()) return { embeddings: null, computed: false };
  const texts = [topicQueryText(topic.profile), ...strategy.angles.map(angleQueryText)];
  const vectors = await embedQueries(texts, deadline);
  if (!vectors) return { embeddings: null, computed: false };
  return {
    embeddings: {
      model: EMBEDDING_MODEL,
      profileHash: strategy.profileHash,
      description: vectors[0],
      angles: Object.fromEntries(angleIds.map((id, i) => [id, vectors[i + 1]])),
    },
    computed: true,
  };
}

export interface RankInput {
  topic: MonitoringTopic;
  strategy: StrategyWithEmbeddings;
  embeddings: TopicEmbeddings | null;
  records: { pub: Publication; angles: string[] }[];
}

/**
 * Score every record for its topic. Records with an embedding get semantic
 * scores; the rest (or all, when the service is down) fall back to TF-IDF
 * similarity, so one failure degrades ranking quality but never stops a run.
 */
export function rankTopicRecords(input: RankInput, vectors: Map<string, number[]> | null): Map<string, HybridResult> {
  const { topic, strategy, embeddings, records } = input;
  const ctx = { profile: topic.profile, strategy, sensitivity: topic.sensitivity };
  const lexical = tfidfSimilarities(
    topicQueryText(topic.profile),
    records.map((r) => `${r.pub.title} ${r.pub.abstract}`),
  );
  const out = new Map<string, HybridResult>();
  records.forEach((r, i) => {
    const v = vectors?.get(r.pub.id);
    const semantic =
      v && embeddings
        ? {
            description: cosine(v, embeddings.description),
            angles: Object.fromEntries(Object.entries(embeddings.angles).map(([id, a]) => [id, cosine(v, a)])),
          }
        : null;
    out.set(r.pub.id, rankRecord(r.pub, ctx, { retrievedBy: r.angles, semantic, lexicalSimilarity: lexical[i] }));
  });
  return out;
}

/** Embeddings for every record in the run, in one pass through the shared cache. */
export async function runEmbeddings(pubs: Publication[], deadline: number): Promise<Map<string, number[]> | null> {
  if (!embeddingsEnabled() || !pubs.length) return null;
  return publicationEmbeddings(pubs, deadline);
}
