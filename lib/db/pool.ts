import "server-only";

import { db } from "@/lib/supabase/admin";
import { isSchemaMissing } from "@/lib/db/evaluations";
import type { Candidate } from "@/lib/monitoring/plan";

/**
 * The candidate pool: promising records that were over a run's assessment
 * limit, carried forward so the next run ranks them again. Without it, a
 * record ranked 26th on a busy day was never seen again once it left the
 * search window. Every function here is a no-op before migration 0005.
 */

/** How long a carried candidate stays eligible. */
export const POOL_DAYS = 30;
/** Only carry candidates scoring at least this; the rest were long shots. */
export const POOL_MIN_SCORE = 35;
/** At most this many carried per topic, best first. */
export const POOL_PER_TOPIC = 40;

export interface PooledEntry {
  topicId: string;
  publicationId: string;
  score: number;
  angle: string | null;
  exploratory: boolean;
  firstSeenAt: number;
}

function warn(error: unknown) {
  console.warn(`[paperpuffin:pool] ${error instanceof Error ? error.message : JSON.stringify(error)}`);
}

export async function loadPool(userId: string): Promise<PooledEntry[]> {
  const { data, error } = await db()
    .from("candidate_pool")
    .select("topic_id, publication_id, score, angle, exploratory, first_seen_at")
    .eq("user_id", userId)
    .gt("expires_at", new Date().toISOString());
  if (error) {
    if (!isSchemaMissing(error)) warn(error);
    return [];
  }
  return (data ?? []).map((r) => ({
    topicId: r.topic_id as string,
    publicationId: r.publication_id as string,
    score: r.score as number,
    angle: (r.angle as string | null) ?? null,
    exploratory: Boolean(r.exploratory),
    firstSeenAt: Date.parse(r.first_seen_at as string),
  }));
}

/**
 * Replace a user's pool with this run's leftovers. The publications must
 * already be stored. Candidates assessed this run are removed by `drop`.
 */
export async function savePool(userId: string, leftover: Map<string, Candidate[]>, now = Date.now()): Promise<number> {
  const rows = [...leftover.entries()].flatMap(([topicId, list]) =>
    list
      .filter((c) => c.prefilter >= POOL_MIN_SCORE)
      .slice(0, POOL_PER_TOPIC)
      .map((c) => {
        // A candidate's eligibility runs from when it was first seen, so one
        // that is outranked every day still expires.
        const firstSeen = c.firstSeenAt ?? now;
        return {
        user_id: userId,
        topic_id: topicId,
        publication_id: c.publication.id,
        score: c.prefilter,
        angle: c.angle ?? null,
        exploratory: Boolean(c.exploratory),
        first_seen_at: new Date(firstSeen).toISOString(),
        last_seen_at: new Date(now).toISOString(),
        expires_at: new Date(firstSeen + POOL_DAYS * 86_400_000).toISOString(),
        };
      })
      .filter((r) => Date.parse(r.expires_at) > now),
  );
  try {
    // Drop what is no longer a leftover (assessed, outranked, or its topic changed).
    const { error: delError } = await db().from("candidate_pool").delete().eq("user_id", userId);
    if (delError) throw delError;
    if (rows.length) {
      const { error } = await db().from("candidate_pool").upsert(rows, { onConflict: "user_id,topic_id,publication_id" });
      if (error) throw error;
    }
    return rows.length;
  } catch (error) {
    if (!isSchemaMissing(error as { code?: string })) warn(error);
    return 0;
  }
}
