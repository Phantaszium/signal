/**
 * What kind of development a record is, and what that says about its
 * evidence. Kind is a fact about the record (from source metadata), kept
 * separate from relevance (the AI's judgement against a topic) and from
 * evidence quality (the AI's judgement of the work itself).
 */

import type { Publication } from "@/lib/types";

export type DevelopmentKind =
  | "original_research"
  | "preprint"
  | "review"
  | "systematic_review"
  | "methods"
  | "conference"
  | "commentary"
  | "correction"
  | "retraction"
  | "trial_registered"
  | "trial_update"
  | "trial_results"
  | "regulatory"
  | "dataset"
  | "software";

export type DevelopmentCategory = "literature" | "clinical" | "regulatory" | "resources";

export const KIND_INFO: Record<
  DevelopmentKind,
  { label: string; category: DevelopmentCategory; peerReviewed: boolean; caveat?: string }
> = {
  original_research: { label: "Research article", category: "literature", peerReviewed: true },
  preprint: { label: "Preprint", category: "literature", peerReviewed: false, caveat: "Not peer reviewed yet." },
  review: { label: "Review", category: "literature", peerReviewed: true, caveat: "Summarises earlier work; no new data." },
  systematic_review: { label: "Systematic review / meta-analysis", category: "literature", peerReviewed: true },
  methods: { label: "Methods / protocol", category: "literature", peerReviewed: true, caveat: "Describes a method or plan, not new findings." },
  conference: { label: "Conference abstract", category: "literature", peerReviewed: false, caveat: "Conference abstract: preliminary, lightly reviewed." },
  commentary: { label: "Commentary", category: "literature", peerReviewed: false, caveat: "Opinion or commentary, not new data." },
  correction: { label: "Correction", category: "literature", peerReviewed: true },
  retraction: { label: "Retraction", category: "literature", peerReviewed: true },
  trial_registered: { label: "New clinical trial", category: "clinical", peerReviewed: false, caveat: "A registered plan: no results yet." },
  trial_update: { label: "Trial update", category: "clinical", peerReviewed: false, caveat: "A registry update, not published results." },
  trial_results: { label: "Trial results posted", category: "clinical", peerReviewed: false, caveat: "Results posted to the registry; not peer reviewed." },
  regulatory: { label: "Regulatory announcement", category: "regulatory", peerReviewed: false, caveat: "An agency announcement, not a research paper." },
  dataset: { label: "Dataset", category: "resources", peerReviewed: false, caveat: "A data release; check how it was produced." },
  software: { label: "Software / tool", category: "resources", peerReviewed: false, caveat: "A software release; not independently validated." },
};

export const CATEGORY_LABEL: Record<DevelopmentCategory, { label: string; detail: string }> = {
  literature: { label: "Papers and preprints", detail: "Journal articles, preprints, reviews and methods papers." },
  clinical: { label: "Clinical trials", detail: "New trials, status changes and posted results." },
  regulatory: { label: "Regulatory news", detail: "FDA and EMA approvals, decisions and safety notices." },
  resources: { label: "Datasets and tools", detail: "New datasets and research software on Zenodo." },
};

/** Map PubMed publication types to a kind. Order matters: the most specific wins. */
export function kindFromPubmedTypes(pubtypes: string[] = []): DevelopmentKind {
  const t = pubtypes.map((x) => x.toLowerCase());
  const has = (s: string) => t.some((x) => x.includes(s));
  if (has("retraction of publication") || has("retracted publication")) return "retraction";
  if (has("published erratum") || has("correction")) return "correction";
  if (has("preprint")) return "preprint";
  if (has("systematic review") || has("meta-analysis")) return "systematic_review";
  if (has("review")) return "review";
  if (has("congress") || has("meeting abstract")) return "conference";
  if (has("editorial") || has("comment") || has("letter") || has("news")) return "commentary";
  if (has("clinical trial protocol") || has("technical report") || has("validation study")) return "methods";
  return "original_research";
}

/** The kind of a record, inferring one for records stored before kinds existed. */
export function kindOf(pub: Pick<Publication, "kind" | "type" | "origin">): DevelopmentKind {
  if (pub.kind) return pub.kind;
  if (pub.type === "preprint") return "preprint";
  if (pub.type === "trial") return "trial_update";
  if (pub.type === "regulatory") return "regulatory";
  return "original_research";
}

/** Plain caveats to show next to a recommendation, from the kind alone. */
export function evidenceCaveat(pub: Pick<Publication, "kind" | "type" | "origin">): string | null {
  return KIND_INFO[kindOf(pub)].caveat ?? null;
}
