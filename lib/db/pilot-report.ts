import "server-only";

import type { Account } from "@/lib/db/accounts";
import { isSchemaMissing } from "@/lib/db/evaluations";
import { featuresFor, type Cohort } from "@/lib/flags";
import { db } from "@/lib/supabase/admin";

/**
 * Pilot behaviour per account, from the events table: what students actually
 * did, not what they said. Retention is measured as return visits in the
 * second and third week after signing up. Admin page only.
 */

export interface PilotRow {
  userId: string;
  email: string;
  cohort: Cohort;
  createdAt: string;
  /** Distinct days with a visit, last 7 and last 21 days. */
  activeDays7: number;
  activeDays21: number;
  lastVisit: string | null;
  /** Visited during days 7–13 / 14–20 after signup; null if that week has not happened yet. */
  week2: boolean | null;
  week3: boolean | null;
  counts: Record<string, number>;
  /** Feedback on recommended papers: saved or marked important vs marked not relevant. */
  useful: number;
  notUseful: number;
}

export type PilotReport = { available: true; rows: PilotRow[] } | { available: false; reason: string };

interface EventRow {
  id: number;
  user_id: string;
  name: string;
  props: Record<string, unknown>;
  created_at: string;
}

const DAY = 86_400_000;

export async function pilotReport(accounts: Account[], days = 60): Promise<PilotReport> {
  try {
    const since = new Date(Date.now() - days * DAY).toISOString();
    const events: EventRow[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db()
        .from("events")
        .select("id, user_id, name, props, created_at")
        .gte("created_at", since)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) {
        if (isSchemaMissing(error)) return { available: false, reason: "Run migration 0006 to start recording pilot activity." };
        throw error;
      }
      events.push(...((data ?? []) as EventRow[]));
      if (!data || data.length < 1000) break;
    }

    const now = Date.now();
    const byUser = new Map<string, EventRow[]>();
    for (const e of events) byUser.set(e.user_id, [...(byUser.get(e.user_id) ?? []), e]);

    const rows = accounts
      .filter((a) => a.approved)
      .map((a): PilotRow => {
        const mine = byUser.get(a.id) ?? [];
        const visits = mine.filter((e) => e.name === "visit").map((e) => Date.parse(e.created_at));
        const daysWith = (sinceMs: number) =>
          new Set(visits.filter((t) => t >= sinceMs).map((t) => new Date(t).toISOString().slice(0, 10))).size;
        const signup = Date.parse(a.createdAt);
        const inWeek = (start: number, end: number) =>
          now < signup + end * DAY ? null : visits.some((t) => t >= signup + start * DAY && t < signup + end * DAY);
        const counts: Record<string, number> = {};
        for (const e of mine) counts[e.name] = (counts[e.name] ?? 0) + 1;
        const recommendedFeedback = mine.filter(
          (e) => (e.name === "paper_saved" || e.name === "paper_feedback") && e.props?.recommended === true,
        );
        return {
          userId: a.id,
          email: a.email,
          cohort: featuresFor(a.flags).cohort,
          createdAt: a.createdAt,
          activeDays7: daysWith(now - 7 * DAY),
          activeDays21: daysWith(now - 21 * DAY),
          lastVisit: visits.length ? new Date(Math.max(...visits)).toISOString() : null,
          week2: inWeek(7, 14),
          week3: inWeek(14, 21),
          counts,
          useful: recommendedFeedback.filter((e) => e.props.action === "important" || (e.props.action === "save" && e.props.saved === true)).length,
          notUseful: recommendedFeedback.filter((e) => e.props.action === "not_relevant" && e.props.dismissed === true).length,
        };
      });
    return { available: true, rows };
  } catch (error) {
    console.error("[paperpuffin:pilot-report] failed", error);
    return { available: false, reason: "The pilot report could not be loaded. Details are in the server logs." };
  }
}
