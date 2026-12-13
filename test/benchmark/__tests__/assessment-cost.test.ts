import { it } from "vitest";
import { evaluateNow } from "@/lib/ai/evaluate";
import { costUsd } from "@/lib/monitoring/cost";
import { BENCH_PROFILES } from "@/test/benchmark/profiles";
import { topic, pub } from "@/test/fixtures";

/** Measures the real token usage of assessments (3 records). SIGNAL_BENCHMARK=1. */
it.skipIf(!process.env.SIGNAL_BENCHMARK)("measures assessment token usage", { timeout: 300_000 }, async () => {
  const hb = BENCH_PROFILES[0];
  const t = topic({ id: "t1", profile: hb.profile });
  const records = [
    pub("x1", "Voxelotor and hemoglobin oxygen affinity in sickle cell disease: a structural and functional study", {
      abstract:
        "Voxelotor binds the N-terminal valine of the hemoglobin alpha chain, stabilising the oxygenated R state and increasing oxygen affinity. ".repeat(6),
    }),
    pub("x2", "Prevalence of anaemia among infants in primary care", {
      abstract: "Cross-sectional study of hemoglobin levels in 1,200 infants. ".repeat(8),
    }),
    pub("x3", "Molecular dynamics of the T-to-R transition in human hemoglobin", {
      abstract: "Microsecond simulations reveal intermediate quaternary states. ".repeat(8),
    }),
  ];
  for (const r of records) {
    const out = await evaluateNow([t], r);
    if (!out.ok) {
      console.log("USAGE", r.id, "failed", out.reason);
      continue;
    }
    const u = out.assessment.usage!;
    console.log(
      "USAGE",
      r.id,
      JSON.stringify(u),
      `relevance ${out.assessment.relevance.score} ${out.assessment.relevanceKind}`,
      `direct $${costUsd(u, out.assessment.model).toFixed(4)} batch $${costUsd({ ...u, batch: true }, out.assessment.model).toFixed(4)}`,
    );
  }
});
