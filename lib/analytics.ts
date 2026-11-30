import "server-only";

import { isSchemaMissing } from "@/lib/db/evaluations";
import { db } from "@/lib/supabase/admin";

/**
 * First-party pilot analytics: what students actually do, stored in our own
 * database (events table). Deliberately minimal:
 *   - a fixed list of event names;
 *   - properties limited to ids, counts and short enumerated values;
 *   - no IP addresses, user agents, search text, notes or other free text.
 * Never throws: analytics must not break what it observes.
 */

export const EVENT_NAMES = [
  "visit",
  "onboarding_completed",
  "topic_created",
  "check_started",
  "paper_opened",
  "paper_saved",
  "paper_feedback",
  "guide_requested",
  "explain_requested",
  "search",
  "briefing_sent",
  "status_note_sent",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

type PropValue = string | number | boolean | null;
/** Only short, non-free-text values are kept. */
const MAX_STRING = 64;

function clean(props: Record<string, PropValue>): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const [k, v] of Object.entries(props).slice(0, 12)) {
    if (typeof v === "string") {
      if (v.length > MAX_STRING) continue;
      out[k] = v;
    } else out[k] = v;
  }
  return out;
}

export async function track(userId: string, name: EventName, props: Record<string, PropValue> = {}): Promise<void> {
  try {
    const { error } = await db().from("events").insert({ user_id: userId, name, props: clean(props) });
    if (error && !isSchemaMissing(error)) throw error;
  } catch (error) {
    console.warn(`[paperpuffin:analytics] ${error instanceof Error ? error.message : JSON.stringify(error)}`);
  }
}

/** Record a visit at most once per user per UTC day. */
export async function trackVisit(userId: string): Promise<void> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const { data, error } = await db()
      .from("events")
      .select("id")
      .eq("user_id", userId)
      .eq("name", "visit")
      .gte("created_at", `${today}T00:00:00Z`)
      .limit(1);
    if (error) {
      if (isSchemaMissing(error)) return;
      throw error;
    }
    if (data?.length) return;
    await track(userId, "visit");
  } catch (error) {
    console.warn(`[paperpuffin:analytics] ${error instanceof Error ? error.message : JSON.stringify(error)}`);
  }
}
