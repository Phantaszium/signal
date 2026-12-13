"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { Panel } from "@/components/ui/primitives";
import { activityEstimate, backfillCheck } from "@/lib/monitoring/activity";
import { useSignal } from "@/lib/store/SignalProvider";
import type { MonitoringTopic } from "@/lib/types";

const REFRESH_MS = 15_000;
/** Stop refreshing after this long; the scheduled check takes over. */
const MAX_WAIT_MS = 20 * 60_000;

/**
 * How active a topic has been, from its first 90-day look-back. While the
 * look-back runs (started when the topic was created), the page refreshes
 * itself until results arrive.
 */
export function TopicActivity({ topic, compact = false }: { topic: MonitoringTopic; compact?: boolean }) {
  const { runs, now } = useSignal();
  const router = useRouter();
  const found = backfillCheck(topic.id, runs);
  const estimate = found ? activityEstimate(found.check, found.run, found.batch) : null;
  // The run row is created a moment after the topic, in the background.
  const starting = !found && !topic.backfilledAt && now - Date.parse(topic.createdAt) < 10 * 60_000;
  const pending = starting || estimate?.state === "pending";

  useEffect(() => {
    if (!pending || Date.now() - Date.parse(topic.createdAt) > MAX_WAIT_MS) return;
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [pending, router, topic.createdAt]);

  if (!estimate && !starting) return null;
  const title = compact ? topic.profile.program : "How active this topic has been";

  if (pending) {
    return (
      <Panel title={title}>
        <p className="text-[13px] font-medium text-ink">Reading the past 90 days of research for this topic…</p>
        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">
          This takes a few minutes. You can leave this page; results appear here when it finishes.
        </p>
      </Panel>
    );
  }

  return (
    <Panel title={title}>
      <p className="text-[13.5px] font-semibold text-ink">{estimate!.headline}</p>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">{estimate!.coverage}</p>
      {estimate!.outlook && <p className="mt-2 text-[12.5px] leading-relaxed text-ink-muted">{estimate!.outlook}</p>}
      {estimate!.suggestBroaden && (
        <Link href={`/topics/${topic.id}`} className="mt-2 inline-block text-[12.5px] font-semibold text-accent hover:underline">
          Review this topic&apos;s terms →
        </Link>
      )}
    </Panel>
  );
}
