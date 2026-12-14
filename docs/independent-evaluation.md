# Independent AI evaluation of the 62-paper relevance benchmark

*2026-12-13. Owner decision: the 62-paper review set is graded blind by
non-Anthropic models instead of by hand. Expert human validation comes
later, from researchers (see "Future expert validation"). Nothing below has
been run yet; running it needs API keys and the owner's cost approval.*

**AI consensus is a provisional reference, not expert human ground truth.**
Evaluator models share blind spots with each other and with the models
being judged (similar training data, similar reading of abstracts). The
results can show whether Sonnet 5.5 is at least as good as Opus 5.5 by an
independent yardstick; they cannot show either is right in the way a
domain expert would judge it.

## Design

| Requirement | How |
|---|---|
| Two evaluators from different families, not Opus 5.5 or Sonnet 5.5 | OpenAI (current flagship GPT model) and Google (current flagship Gemini Pro model). Exact model ids are read from each provider's model list when the keys are available and recorded in every output file. |
| Identical inputs | `benchmark/independent/prompt.mjs`: the same instructions, rubric and message for both. The message holds only the profile's title and description, the paper title and the abstract (no URL, source, date, id or kind). |
| No access to labels, Claude assessments or each other | The harness reads only `benchmark/review/items.json`. Each paper is a separate request with no conversation history; OpenAI requests use `store: false`. A test fails if the prompt or runner code refers to `key.json`, `labels/`, `model-compare/` or another run's output. |
| Randomized order | Seeded shuffle per evaluator and pass, recorded in the output. Because every paper is graded in its own request, order cannot bias one grade through another; randomizing still spreads any drift over time (rate limiting, provider changes) across profiles. |
| Grade 0–3, confidence, justification | Enforced by a JSON schema; output that does not match is retried once, then recorded as missing. |
| Rubric | Verbatim from the blind human review page: 3 highly relevant, 2 relevant, 1 adjacent, 0 not relevant; "judge the science, not shared keywords". |
| Failures kept apart | Safety refusals are recorded as `refused` and never retried or sent elsewhere. Rate limits, overload and network errors are retried up to 4 times with backoff. Invalid output is retried once. Anything else is `missing`. None of these become a grade. |
| Consensus | An item has a reference label only when both evaluators gave the same grade. Disagreements are flagged, never averaged or forced. A second pass of each evaluator (different order) measures test-retest stability; "stable consensus" items agree in all four gradings. |
| Candidates | The existing Opus 5.5 and Sonnet 5.5 assessments of the same 62 papers (`benchmark/model-compare/results.json`, collected 2026-12-13 with the production prompt). Scores map to grades with the same bands as before (≥80 → 3, ≥60 → 2, ≥40 → 1). No new Claude calls. Records Opus declined are reported separately and also scored as "not shown", which is what the production policy (no fallback) would do. |

## Metrics (`node benchmark/independent/score.mjs`)

* Precision, recall, F1, false-positive and false-negative rates at ≥2 and ≥3.
* Quadratic-weighted Cohen's kappa and exact agreement.
* Missed highly relevant papers (consensus 3, model below 2 or no answer).
* All of the above per research profile.
* Evaluator agreement (exact, within one, weighted kappa, confusion matrix),
  agreement by stated confidence, test-retest per evaluator.
* Cost, latency (median, p90) and refusal and missing counts, for the
  evaluators and for Opus and Sonnet.
* Sensitivity: the comparison re-run against consensus only, stable
  consensus only, each evaluator alone, and disagreements resolved to the
  lower and to the higher grade, plus a paired bootstrap 95% interval for the
  Sonnet minus Opus difference in F1 and kappa. A conclusion that flips
  between these is reported as not established.
* A list of items for future expert review: disagreements of 2+ grades, any
  refusal or gap, and low-confidence calls.

With 62 papers (fewer with consensus), differences of a few points are
within noise; the bootstrap interval says how much.

## Cost estimate and approval

Measured input: about 840 tokens per request (dry run), 62 requests per
pass. Output: about 100 tokens of JSON plus the model's reasoning, assumed
2,000 tokens per request (worst case 4,000).

Prices below are the current flagship list prices as reported by
third-party pricing pages in December 2026; the official pricing pages are
checked before running and the prices actually used are recorded in the
output.

| Run | Expected | Worst case |
|---|---|---|
| Smoke test, 3 papers per evaluator | $0.50 | $1 |
| GPT flagship (about $8 / $40 per 1M input / output), per pass | $5.70 | $10.40 |
| Gemini Pro (about $4 / $20 per 1M), per pass | $2.90 | $5.20 |
| **Both evaluators, two passes** | **about $18** | about $32 |

Proposed: approve **$25**, with hard per-run caps enforced by the harness
(`--max-usd`). The smoke test runs first and measures the real cost per
paper; if the projection for the full plan exceeds the approval, the
evaluation stops and asks again. A single pass of each evaluator (about $9)
gives the comparison but no test-retest measure.

## Credentials and services needed

* **OpenAI API key** (platform.openai.com) with billing enabled, ideally a
  dedicated project with a monthly spending limit of about $15.
* **Google Gemini API key** (aistudio.google.com) on a **paid** (billing
  enabled) project. On the free tier Google may use prompts and responses to
  improve its products, and rate limits are low.
* Keys go in a file outside the repository, e.g.
  `~/.config/paperpuffin/eval.env` (`chmod 600`) containing
  `OPENAI_API_KEY=…` and `GEMINI_API_KEY=…`. They are read from the
  environment, never printed, logged or committed. Do not paste them into
  chat.
* Data sent: the five synthetic benchmark profiles (`test/benchmark/profiles.ts`)
  and public titles and abstracts. No user data and nothing confidential.

## Running it

```sh
set -a; . ~/.config/paperpuffin/eval.env; set +a
node benchmark/independent/run.mjs --provider openai --model <id> --price-in 8 --price-out 40 --max-usd 1 --limit 3
node benchmark/independent/run.mjs --provider gemini --model <id> --price-in 4 --price-out 20 --max-usd 1 --limit 3
# full runs, passes 1 and 2
node benchmark/independent/run.mjs --provider openai --model <id> --price-in 8 --price-out 40 --max-usd 8 --pass 1
node benchmark/independent/run.mjs --provider gemini --model <id> --price-in 4 --price-out 20 --max-usd 5 --pass 1
# … --pass 2 for each
node benchmark/independent/score.mjs
```

## Future expert validation (decided, not implemented)

Expert judgments will come from the people the product is for, not from a
one-off labelling exercise:

1. **Lightweight feedback in briefings.** Each item in a research briefing
   carries a one-tap rating (e.g. "useful / not for me", optionally the same
   0–3 scale) and an optional "why". Ratings are stored per item, profile
   and model version, so precision can be measured on real briefings. Recall
   needs a separate small sample: occasionally include a few items the
   system ranked just below the cut, labelled as such, and ask whether they
   should have been shown.
2. **Customer discovery and pilots.** In interviews and pilot reviews,
   researchers grade a short set of their own program's items (including
   the flagged items from this evaluation where the field matches) and
   explain what makes an item material. These become the expert labels for
   the R&D benchmark (docs/rd-intelligence-architecture.md, "R&D
   evaluation").
3. **Use.** Expert labels replace the AI consensus as the reference where
   they exist; the same score script is reused. Agreement between experts
   and the AI consensus is itself reported, so we learn how far the AI
   reference can be trusted.

Constraints for when this is built: feedback is opt-in and never required
to read a briefing; ratings carry ids, not program text, in analytics; a
pilot customer's ratings are confidential to that customer.
