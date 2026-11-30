/**
 * Kinds of AI failure, and what a student is told about each. Pure, so the
 * monitoring status shown in the browser can use it.
 */

export type AiErrorKind =
  | "no_credit"
  | "auth"
  | "rate_limited"
  | "overloaded"
  | "invalid_request"
  | "network"
  | "declined"
  | "malformed"
  | "budget_exceeded";

/** Failures that will hit every call until someone fixes them; stop sending work. */
export const BLOCKING_KINDS: ReadonlySet<AiErrorKind> = new Set(["no_credit", "auth", "budget_exceeded"]);

/** What a student is told. Never blames their topic for a failure on our side. */
export const AI_FAILURE_COPY: Record<AiErrorKind, string> = {
  no_credit: "PaperPuffin's paper-reading service was unavailable, so new candidates were not assessed.",
  auth: "PaperPuffin's paper-reading service was unavailable, so new candidates were not assessed.",
  budget_exceeded: "PaperPuffin paused paper reading for today to stay within its spending limit.",
  rate_limited: "The paper-reading service was busy, so some candidates were not assessed.",
  overloaded: "The paper-reading service was overloaded, so some candidates were not assessed.",
  invalid_request: "Some candidates could not be assessed because of an error on our side.",
  network: "The paper-reading service could not be reached, so some candidates were not assessed.",
  declined: "Some candidates were declined by the paper-reading service.",
  malformed: "Some assessments came back unreadable.",
};

