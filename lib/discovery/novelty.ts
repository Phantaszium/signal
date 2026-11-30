/**
 * Telling new developments from existing literature.
 *
 * Four dates are kept apart:
 *   publishedAt       the source's publication date (may be an issue date)
 *   firstAvailableAt  when the record first became public (PubMed entry
 *                     date, preprint posting date, trial first-posted date)
 *   updatedAt         the last meaningful update (a trial's status change or
 *                     posted results)
 *   evaluatedAt       when PaperPuffin found and assessed it
 *
 * A record is "new" when it became available, or was meaningfully updated,
 * shortly before PaperPuffin found it. A paper from three months ago that
 * PaperPuffin found today, for instance in a topic's first look-back, is
 * "earlier": shown as existing literature, never as a new development.
 */

import type { Publication } from "@/lib/types";

const DAY = 86_400_000;

/** Newer than this when found counts as new. Covers indexing lag and weekly digests. */
export const NEW_WITHIN_DAYS = 21;

export type Freshness = "new" | "updated" | "earlier";

const parse = (iso?: string | null) => (iso ? Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : iso) : NaN);

export function availableAt(pub: Pick<Publication, "firstAvailableAt" | "publishedAt">): string {
  return pub.firstAvailableAt ?? pub.publishedAt;
}

export function freshness(
  pub: Pick<Publication, "firstAvailableAt" | "publishedAt" | "updatedAt">,
  foundAt: string,
): Freshness {
  const found = parse(foundAt);
  if (Number.isNaN(found)) return "new";
  const available = parse(availableAt(pub));
  // A date in the future (an issue date) or missing counts as just published.
  if (Number.isNaN(available) || found - available <= NEW_WITHIN_DAYS * DAY) return "new";
  const updated = parse(pub.updatedAt);
  if (!Number.isNaN(updated) && found - updated <= NEW_WITHIN_DAYS * DAY) return "updated";
  return "earlier";
}

export const FRESHNESS_LABEL: Record<Freshness, string> = {
  new: "New",
  updated: "Updated",
  earlier: "Earlier work",
};
