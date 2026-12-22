import { describe, expect, it } from "vitest";
import { day, endOf, startOf } from "../src/dates.ts";

describe("day", () => {
  it.each(["2026-12-21", "2024-02-29", "2026-01-01"])("accepts %s", (d) => {
    expect(day.safeParse(d).success).toBe(true);
  });

  it.each(["2026-02-30", "2025-02-29", "2026-13-01", "2026-1-1", "21-12-2026", "2026-12-21T00:00:00Z", ""])("refuses %j", (d) => {
    expect(day.safeParse(d).success).toBe(false);
  });
});

describe("startOf and endOf", () => {
  it("give the UTC start of the day and of the next day", () => {
    expect(startOf("2026-12-21")).toBe("2026-12-21T00:00:00.000Z");
    expect(endOf("2026-12-21")).toBe("2026-12-22T00:00:00.000Z");
  });

  it("cross month, year and leap-day ends", () => {
    expect(endOf("2026-12-31")).toBe("2027-01-01T00:00:00.000Z");
    expect(endOf("2024-02-28")).toBe("2024-02-29T00:00:00.000Z");
    expect(endOf("2026-02-28")).toBe("2026-03-01T00:00:00.000Z");
  });
});
