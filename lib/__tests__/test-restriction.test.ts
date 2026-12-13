import { afterEach, describe, expect, it } from "vitest";
import { allowedUnderRestriction, restrictionActive } from "@/lib/test-restriction";

describe("test restriction", () => {
  afterEach(() => {
    delete process.env.SIGNAL_RESTRICT_TO_EMAILS;
  });

  it("allows everyone when unset (production)", () => {
    expect(restrictionActive()).toBe(false);
    expect(allowedUnderRestriction("student@uni.edu")).toBe(true);
  });

  it("allows only listed addresses and domains when set", () => {
    process.env.SIGNAL_RESTRICT_TO_EMAILS = " qa+1@example.org , @pp-test.example ";
    expect(restrictionActive()).toBe(true);
    expect(allowedUnderRestriction("QA+1@example.org")).toBe(true);
    expect(allowedUnderRestriction("anyone@pp-test.example")).toBe(true);
    expect(allowedUnderRestriction("student@uni.edu")).toBe(false);
    expect(allowedUnderRestriction("qa+2@example.org")).toBe(false);
    expect(allowedUnderRestriction(null)).toBe(false);
  });
});
