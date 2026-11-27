import { describe, expect, it } from "vitest";
import { ProblemDetails } from "./problem";

describe("ProblemDetails", () => {
  it("parses a minimal 404 problem", () => {
    const parsed = ProblemDetails.parse({ title: "Not Found", status: 404, code: "not-found" });
    expect(parsed).toMatchObject({ title: "Not Found", status: 404, code: "not-found" });
  });

  it("defaults type to about:blank", () => {
    expect(ProblemDetails.parse({ title: "Not Found", status: 404 }).type).toBe("about:blank");
  });

  it("keeps unknown extension members", () => {
    const parsed = ProblemDetails.parse({
      title: "Conflict",
      status: 409,
      current_status: "canceled",
    });
    expect(parsed).toHaveProperty("current_status", "canceled");
  });

  it("rejects a status outside 4xx-5xx", () => {
    expect(ProblemDetails.safeParse({ title: "OK", status: 200 }).success).toBe(false);
  });
});
