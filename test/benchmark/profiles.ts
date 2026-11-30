import { EXAMPLE_PROFILE } from "@/lib/data/profile";
import type { TopicProfile } from "@/lib/types";

/**
 * Benchmark research profiles: different disciplines and degrees of
 * specificity. The term lists are what the previous onboarding would have
 * produced and a student would plausibly accept; the old pipeline searches
 * them, the new one writes its own angles from the same profile.
 */
export interface BenchProfile {
  id: string;
  discipline: string;
  specificity: "broad" | "moderate" | "niche";
  profile: TopicProfile;
}

const blank = { synonyms: [], genes: [], organisms: [], diseases: [], techniques: [], organizations: [], exclusions: [] };

export const BENCH_PROFILES: BenchProfile[] = [
  {
    id: "hemoglobin",
    discipline: "Biochemistry / biophysics",
    specificity: "moderate",
    profile: {
      ...blank,
      program: "Hemoglobin Oxygenation",
      description:
        "I'm studying how hemoglobin binds and releases oxygen under different physiological conditions, particularly how changes in pH, temperature, carbon dioxide concentration, and 2,3-BPG affect oxygen affinity. I'm interested in the molecular mechanisms behind cooperative oxygen binding and the structural transitions between hemoglobin's oxygenated and deoxygenated states. My project involves analyzing oxygen dissociation curves and using computational models to investigate how mutations in hemoglobin influence oxygen transport. I'd particularly like to find research on allosteric regulation, hemoglobin variants, molecular dynamics simulations, and potential therapeutic applications for disorders such as sickle cell disease.",
      keywords: ["hemoglobin", "oxygen affinity", "oxygen dissociation curve", "allosteric regulation", "Bohr effect", "cooperative binding"],
      synonyms: ["haemoglobin", "2,3-BPG"],
      genes: ["HBB", "HBA1"],
      diseases: ["sickle cell disease", "thalassemia"],
      techniques: ["molecular dynamics", "oxygen equilibrium curves"],
    },
  },
  {
    id: "cdiff",
    discipline: "Microbiology",
    specificity: "moderate",
    profile: EXAMPLE_PROFILE,
  },
  {
    id: "spectinomycin",
    discipline: "Experimental evolution",
    specificity: "niche",
    profile: {
      ...blank,
      program: "Spectinomycin Resistance in V. natriegens",
      description:
        "Adaptation and resistance mutations to spectinomycin in Vibrio natriegens, using experimental evolution in a morbidostat to map ribosomal mutations and their fitness costs.",
      keywords: ["spectinomycin", "antibiotic resistance evolution", "aminoglycoside resistance", "ribosomal mutations", "fitness cost"],
      genes: ["rpsE", "ribosomal protein S5"],
      organisms: ["Vibrio natriegens"],
      techniques: ["morbidostat", "experimental evolution", "adaptive laboratory evolution"],
    },
  },
  {
    id: "ripples",
    discipline: "Systems neuroscience",
    specificity: "moderate",
    profile: {
      ...blank,
      program: "Hippocampal sharp-wave ripples and memory consolidation",
      description:
        "I'm a master's student recording hippocampal local field potentials in rats to study how sharp-wave ripples during sleep support memory consolidation, including replay of place-cell sequences and hippocampal-cortical coordination with sleep spindles. I use silicon probe recordings and closed-loop ripple disruption.",
      keywords: ["sharp-wave ripples", "memory consolidation", "hippocampal replay", "sleep spindles", "place cells"],
      synonyms: ["SWR", "SPW-R"],
      organisms: ["Rattus norvegicus"],
      techniques: ["silicon probe", "local field potential", "closed-loop stimulation", "optogenetics"],
    },
  },
  {
    id: "coral",
    discipline: "Marine ecology",
    specificity: "broad",
    profile: {
      ...blank,
      program: "Coral bleaching and thermal tolerance",
      description:
        "I study how reef-building corals tolerate marine heatwaves: the role of their Symbiodiniaceae symbionts, symbiont shuffling after bleaching, and whether heat-tolerant populations can be used in assisted evolution and restoration.",
      keywords: ["coral bleaching", "thermal tolerance", "symbiont shuffling", "marine heatwaves", "assisted evolution"],
      synonyms: ["Symbiodiniaceae", "zooxanthellae"],
      organisms: ["Acropora", "Symbiodinium"],
      techniques: ["ITS2 sequencing", "heat stress assays"],
    },
  },
];
