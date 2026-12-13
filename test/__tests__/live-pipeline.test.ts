import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { evaluateNow } from "@/lib/ai/evaluate";
import { generateGuide } from "@/lib/ai/student";
import { triage } from "@/lib/ai/triage";
import { searchLiterature } from "@/lib/ingestion/europepmc";
import type { StudentProfile } from "@/lib/types";
import { profile, topic } from "../fixtures";

const student: StudentProfile = {
  academicLevel: "undergraduate",
  field: "Microbiology",
  researchQuestion: "How does Vibrio natriegens evolve resistance to spectinomycin, and at what fitness cost?",
  projectDescription: "Experimental evolution of V. natriegens under spectinomycin in a morbidostat, sequencing resistant lineages.",
  foundationalPapers: [],
  explanationLevel: null,
  updatedAt: null,
};

const spectinomycin = topic({
  profile: profile({
    program: "Spectinomycin Resistance in V. natriegens",
    description: "Adaptation and resistance mutations to spectinomycin in Vibrio natriegens.",
    keywords: ["spectinomycin", "antibiotic resistance evolution", "ribosomal mutations", "fitness cost"],
    genes: ["rpsE"],
    organisms: ["Vibrio natriegens"],
    techniques: ["morbidostat", "experimental evolution"],
  }),
});

/**
 * Live end-to-end check of the student path with real sources and real AI:
 * Discover search, the relevance screen, the full assessment, and a study
 * guide. Costs a few cents of AI. No database writes are required (usage
 * recording is best-effort). Run with SIGNAL_LIVE_AI_TESTS=1.
 */
it.skipIf(!process.env.SIGNAL_LIVE_AI_TESTS)("search, screen, assess and explain a real paper", { timeout: 300_000 }, async () => {
  const search = await searchLiterature("spectinomycin resistance rpsE", { type: "all", openAccessOnly: false, sort: "relevance" }, {});
  if (!search.ok) throw new Error(`search failed: ${search.reason}`);
  console.log(`search: ${search.total} results${search.fallback ? ` (fallback ${search.fallback})` : ""}; first: ${search.hits[0]?.publication.title}`);
  expect(search.hits.length).toBeGreaterThan(0);
  const pub = search.hits.find((h) => h.publication.abstract)?.publication;
  expect(pub).toBeTruthy();

  const meta = { workflow: "explain" as const };
  const screen = await triage([spectinomycin], pub!, student, meta);
  console.log(`screen: ${JSON.stringify(screen).slice(0, 300)}`);

  const outcome = await evaluateNow([spectinomycin], pub!, student, meta);
  if (!outcome.ok) throw new Error(`assessment failed: ${outcome.reason}`);
  console.log(`assessment: relevance ${outcome.assessment.relevance.score}; ${outcome.assessment.relevance.reason.slice(0, 200)}`);
  expect(outcome.assessment.relevance.score).toBeGreaterThanOrEqual(0);

  const guide = await generateGuide(pub!, "beginner", { topics: [spectinomycin], student });
  if (!guide.ok) throw new Error(`guide failed: ${guide.reason}`);
  console.log(`guide: ${JSON.stringify(guide.value).length} chars; keys ${Object.keys(guide.value).join(", ")}`);
});
