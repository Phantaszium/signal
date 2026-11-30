import "server-only";

/**
 * Regulatory announcements: FDA press releases and EMA news.
 *
 * Both agencies publish official RSS feeds of their announcements:
 * approvals, rejections, safety communications, advisory meetings. The feeds
 * are small (tens of items), cannot be searched, and are shared by every
 * topic, like the bioRxiv feed: they are read once per run and each topic
 * keeps only the items that satisfy one of its search angles.
 *
 * Industry press releases are deliberately not a source: there is no
 * official, reliable, topic-searchable feed of them, and the scientifically
 * meaningful ones surface here (regulatory decisions), on
 * ClinicalTrials.gov (registrations, status changes, results) or as papers.
 */

import type { Publication, PublicationOrigin } from "@/lib/types";
import { collapseWhitespace, fetchWithDeadline, logSourceFailure, teaser, type SourceResult } from "./http";

const FEEDS: { origin: Extract<PublicationOrigin, "fda" | "ema">; label: string; url: string }[] = [
  {
    origin: "fda",
    label: "U.S. Food and Drug Administration",
    url: "https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/press-releases/rss.xml",
  },
  { origin: "ema", label: "European Medicines Agency", url: "https://www.ema.europa.eu/en/news.xml" },
];

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const tag = (item: string, name: string) => {
  const m = item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? collapseWhitespace(decode(m[1]).replace(/<[^>]+>/g, " ")) : "";
};

const slug = (s: string) => s.replace(/^https?:\/\/[^/]+\//, "").replace(/[^a-zA-Z0-9]+/g, "-").slice(-80);

/** Parse an RSS 2.0 feed into publications. Items outside the window are dropped. */
export function parseRegulatoryFeed(
  xml: string,
  feed: (typeof FEEDS)[number],
  window: { from: string; to: string },
): Publication[] {
  const items = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  const out: Publication[] = [];
  for (const item of items) {
    const title = tag(item, "title");
    const link = tag(item, "link") || tag(item, "guid");
    const description = tag(item, "description");
    const date = new Date(tag(item, "pubDate") || tag(item, "dc:date"));
    if (!title || !link || Number.isNaN(date.getTime())) continue;
    const day = date.toISOString().slice(0, 10);
    if (day < window.from || day > window.to) continue;
    out.push({
      id: `${feed.origin}-${slug(link)}`,
      title,
      source: feed.label,
      publishedAt: day,
      firstAvailableAt: day,
      type: "regulatory",
      kind: "regulatory",
      authors: [],
      summary: teaser(description, title),
      abstract: `Official announcement from the ${feed.label}.\n${description || title}`,
      tags: [],
      organizations: [feed.label],
      origin: feed.origin,
      url: link.replace(/^http:/, "https:"),
    });
  }
  return out;
}

/** Read every regulatory feed once. Null if none could be read. */
export async function fetchRegulatory(window: { from: string; to: string; deadline: number }): Promise<SourceResult | null> {
  const results = await Promise.all(
    FEEDS.map(async (feed) => {
      try {
        const res = await fetchWithDeadline(feed.url, window.deadline, 12_000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return parseRegulatoryFeed(await res.text(), feed, window);
      } catch (error) {
        logSourceFailure(feed.origin, error);
        return null;
      }
    }),
  );
  if (results.every((r) => r === null)) return null;
  const publications = results.flatMap((r) => r ?? []);
  const failed = FEEDS.filter((_, i) => results[i] === null).map((f) => f.origin.toUpperCase());
  return {
    publications,
    scanned: publications.length,
    complete: failed.length === 0,
    note: failed.length ? `${failed.join(", ")} feed could not be read.` : undefined,
  };
}
