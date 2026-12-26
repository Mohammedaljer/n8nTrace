import { describe, expect, it } from "vitest";
import { getSafeReturnTo } from "@/security/returnTo";

describe("getSafeReturnTo", () => {
  const origin = "https://trace.example.com";

  it("preserves local paths, query strings, and fragments", () => {
    expect(
      getSafeReturnTo("/executions?status=failed#latest", origin),
    ).toBe("/executions?status=failed#latest");
  });

  it.each([
    null,
    "dashboard",
    "https://attacker.example/steal",
    "//attacker.example/steal",
    "/\\attacker.example/steal",
    "/%5C%5Cattacker.example/steal",
    "/%2F%2Fattacker.example/steal",
    "/invalid%",
  ])("rejects an unsafe redirect target: %s", (value) => {
    expect(getSafeReturnTo(value, origin)).toBe("/dashboard");
  });
});
