"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { track } from "@/lib/analytics";
import { requireAccount } from "@/lib/auth/session";
import { strategyIsCurrent } from "@/lib/discovery/angles";
import { runInitialCheck } from "@/lib/monitoring/run";
import { generateStrategy } from "@/lib/discovery/strategy";
import { ALL_SOURCES, createTopic, deleteTopic, getTopic, listTopics, saveTopicStrategy, updateTopic } from "@/lib/db/topics";
import type { SourceKey, TopicProfile } from "@/lib/types";

/**
 * Write the topic's search angles now, while the student is saving it, so
 * the first check does not wait for them. Failures fall back to angles
 * derived from the terms, and the run retries the AI later.
 */
async function refreshStrategy(topicId: string, profile: TopicProfile, context: string, userId: string): Promise<void> {
  try {
    const strategy = await generateStrategy(profile, { context, timeoutMs: 25_000, userId, topicId });
    await saveTopicStrategy(topicId, strategy);
  } catch (error) {
    console.warn(`[paperpuffin:strategy] could not store strategy for ${topicId}`, error);
  }
}

const term = z.string().trim().min(1).max(120);
const list = z.array(term).max(40);

/** More than this and a user's checks get slow and costly; ask them to merge topics. */
const MAX_TOPICS = 8;

const topicSchema = z.object({
  profile: z.object({
    program: z.string().trim().min(2, "Give the topic a short name.").max(120),
    description: z.string().trim().max(2000),
    keywords: list.min(1, "Add at least one keyword."),
    synonyms: list,
    genes: list,
    organisms: list,
    diseases: list,
    techniques: list,
    organizations: list,
    exclusions: list,
  }),
  sensitivity: z.enum(["broad", "balanced", "strict"]),
  sources: z
    .array(z.enum(ALL_SOURCES as [SourceKey, ...SourceKey[]]))
    .min(1, "Choose at least one source to search."),
  active: z.boolean(),
});

export type SaveTopicResult = { ok: true; id: string } | { ok: false; error: string };

/** Create (id null) or update one of the signed-in user's topics. Used by onboarding and /topics. */
export async function saveTopicAction(id: string | null, input: unknown): Promise<SaveTopicResult> {
  const account = await requireAccount();
  const parsed = topicSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };

  if (id) {
    const valid = z.string().uuid().safeParse(id);
    if (!valid.success) return { ok: false, error: "That topic no longer exists." };
    const before = await getTopic(account.id, valid.data);
    await updateTopic(account.id, valid.data, parsed.data);
    if (!strategyIsCurrent(before?.strategy, parsed.data.profile)) {
      await refreshStrategy(valid.data, parsed.data.profile, account.student?.projectDescription ?? "", account.id);
    }
    revalidatePath("/", "layout");
    return { ok: true, id: valid.data };
  }

  const existing = await listTopics(account.id);
  if (existing.length >= MAX_TOPICS) {
    return { ok: false, error: `You can follow up to ${MAX_TOPICS} topics. Remove or merge one first.` };
  }
  // The sources are what the student chose in the form (its defaults are
  // set there); they are never overridden here.
  const created = await createTopic(account.id, parsed.data);
  await track(account.id, "topic_created", { sources: parsed.data.sources.length, topics: existing.length + 1 });
  // After the response: the first 90-day look-back (approved accounts), which
  // also writes the search angles; otherwise just the angles.
  after(async () => {
    if (account.approved) await runInitialCheck(account, created);
    else await refreshStrategy(created, parsed.data.profile, account.student?.projectDescription ?? "", account.id);
  });
  revalidatePath("/", "layout");
  return { ok: true, id: created };
}

export async function deleteTopicAction(id: string): Promise<SaveTopicResult> {
  const account = await requireAccount();
  const valid = z.string().uuid().safeParse(id);
  if (!valid.success) return { ok: false, error: "That topic no longer exists." };
  const topics = await listTopics(account.id);
  if (topics.length <= 1) {
    return { ok: false, error: "PaperPuffin needs at least one topic. Edit this one instead, or add another first." };
  }
  await deleteTopic(account.id, valid.data);
  revalidatePath("/", "layout");
  return { ok: true, id: valid.data };
}
