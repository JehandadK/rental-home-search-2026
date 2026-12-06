/**
 * Dates as the user reads them. Timestamps are stored as UTC instants, and
 * the homes are in Japan: the UTC day is yesterday's date there until 09:00.
 */
const japanDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The Japan calendar day ("2026-12-06") of an ISO timestamp; the text itself when it is not a time. */
export function japanDay(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso.slice(0, 10);
  const parts = japanDayFormat.formatToParts(new Date(time));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
