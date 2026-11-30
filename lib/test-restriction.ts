/**
 * Test restriction for deployments that share the production database (Vercel
 * previews). When SIGNAL_RESTRICT_TO_EMAILS is set, a comma-separated list of
 * addresses or "@domain" entries:
 *   - email is only delivered to matching addresses (others are logged, not sent);
 *   - scheduled sweeps and finalization only touch matching accounts, so a test
 *     sweep never writes briefings or spends AI credit for real users.
 * Unset (production): no effect.
 */

function entries(): string[] | null {
  const raw = process.env.SIGNAL_RESTRICT_TO_EMAILS?.trim();
  if (!raw) return null;
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function restrictionActive(): boolean {
  return entries() !== null;
}

/** Whether this address may receive email and be swept under the restriction. */
export function allowedUnderRestriction(email: string | null | undefined): boolean {
  const list = entries();
  if (!list) return true;
  const e = (email ?? "").trim().toLowerCase();
  if (!e) return false;
  return list.some((entry) => (entry.startsWith("@") ? e.endsWith(entry) : e === entry));
}
