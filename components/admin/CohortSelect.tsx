"use client";

import { useTransition } from "react";
import { setCohortAction } from "@/app/(app)/admin/actions";

/** Pilot cohort for one account. */
export function CohortSelect({ userId, cohort }: { userId: string; cohort: "A" | "B" | "C" }) {
  const [pending, startTransition] = useTransition();
  return (
    <select
      aria-label="Pilot cohort"
      defaultValue={cohort}
      disabled={pending}
      onChange={(e) => {
        const next = e.target.value;
        startTransition(() => setCohortAction(userId, next));
      }}
      className="rounded-lg border border-line bg-surface px-2 py-1 text-[12px] text-ink"
    >
      <option value="A">A · monitoring</option>
      <option value="B">B · + reading plans</option>
      <option value="C">C · + assistant</option>
    </select>
  );
}
