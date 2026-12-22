import { z } from "zod";

/** A calendar day in UTC, as YYYY-MM-DD. */
export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** True if the string is a real day ("2026-02-30" is not). */
function isRealDay(day: string): boolean {
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

export const day = z
  .string()
  .regex(DAY_PATTERN, "use the form YYYY-MM-DD")
  .refine(isRealDay, "not a real calendar day");

/** Start of a UTC day, as an ISO timestamp. */
export const startOf = (d: string) => `${d}T00:00:00.000Z`;

/** Start of the UTC day after `d`: the exclusive end of a range that includes all of `d`. */
export function endOf(d: string): string {
  const next = new Date(`${d}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

/** Today in UTC, as YYYY-MM-DD. */
export const today = () => new Date().toISOString().slice(0, 10);

/** The UTC day `n` days before today, as YYYY-MM-DD. */
export function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
