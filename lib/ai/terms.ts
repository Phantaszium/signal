/**
 * Clean-up for AI-suggested search terms, applied before the student sees
 * them. Every term is searched on its own (terms are ORed in the PubMed
 * query), so one broad term can bury a topic in off-target papers. The model
 * is told this in its prompt; these rules catch the cases it still gets wrong.
 */

export interface TermLists {
  topicName: string;
  keywords: string[];
  synonyms: string[];
  genes: string[];
  organisms: string[];
  diseases: string[];
  techniques: string[];
}

/**
 * A short topic name from the research question, for when the AI name is
 * unavailable: no trailing question mark, cut at a word boundary to at most
 * 60 characters. The full question is kept in the topic description.
 */
export function fallbackTopicName(question: string): string {
  const q = question.trim().replace(/\s+/g, " ").replace(/[?.!]+$/, "");
  if (q.length <= 60) return q;
  const cut = q.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[,;:]$/, "")}…`;
}

/** Organisms that never narrow a search: most of PubMed is about humans. */
const UNNARROWING_ORGANISMS = new Set(["homo sapiens", "human", "humans", "h. sapiens"]);

/** Lowercase and fold British spellings, so "haemoglobin" compares equal to "hemoglobin". */
function fold(term: string): string {
  return term.toLowerCase().replace(/ae/g, "e").replace(/oe/g, "e").trim();
}

function words(term: string): string[] {
  return fold(term).split(/[^a-z0-9,-]+/).filter(Boolean);
}

/**
 * A single word that also appears inside a longer suggested phrase is broader
 * than that phrase ("haemoglobin" next to "hemoglobin oxygen affinity"), so it
 * would retrieve everything the phrase does and much more.
 */
function isRedundantBroadWord(term: string, phrases: string[]): boolean {
  const own = words(term);
  if (own.length !== 1) return false;
  return phrases.some((p) => {
    const w = words(p);
    return w.length > 1 && w.includes(own[0]);
  });
}

function tidy(xs: string[], n: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of xs) {
    const x = raw.trim();
    if (x.length <= 1 || x.length > 120 || seen.has(fold(x))) continue;
    seen.add(fold(x));
    out.push(x);
  }
  return out.slice(0, n);
}

export function tidySuggestedTerms(v: TermLists): TermLists {
  const phrases = [...v.keywords, ...v.synonyms];
  const narrow = (xs: string[]) => xs.filter((x) => !isRedundantBroadWord(x, phrases));
  return {
    topicName: v.topicName.trim().slice(0, 120),
    keywords: tidy(narrow(v.keywords), 8),
    synonyms: tidy(narrow(v.synonyms), 6),
    genes: tidy(v.genes, 10),
    organisms: tidy(v.organisms.filter((o) => !UNNARROWING_ORGANISMS.has(o.trim().toLowerCase())), 6),
    diseases: tidy(v.diseases, 3),
    techniques: tidy(v.techniques, 8),
  };
}
