import { describe, expect, it } from "vitest";

describe("src/db public API", () => {
  it("exports no pool: withTenant() is the only way to reach the database", async () => {
    const exported = Object.keys(await import("../../src/db")).sort();
    expect(exported).toEqual(["createDatabase", "parseInt8"]);
  });
});
