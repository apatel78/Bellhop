/** The owner's day. The daily cap and backups follow it. */
const ZONE = "America/Chicago";

const parts = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "longOffset",
});

function local(ms: number) {
  const p = Object.fromEntries(parts.formatToParts(ms).map((part) => [part.type, part.value]));
  const offset = p.timeZoneName!.replace("GMT", "") || "+00:00";
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}`, offset };
}

/** 2026-12-26 */
export const localDate = (ms: number): string => local(ms).date;

/** 2026-12-26T13:36:09-06:00 */
export function localIso(ms: number): string {
  const { date, time, offset } = local(ms);
  return `${date}T${time}${offset}`;
}

/** Midnight at the start of the day that ms falls in, or of a later day. */
export function dayStart(ms: number, daysLater = 0): number {
  const noon = Date.parse(`${localDate(ms)}T12:00:00Z`) + daysLater * 24 * 60 * 60 * 1000;
  const date = new Date(noon).toISOString().slice(0, 10);
  // Clocks change at 2 AM, so the offset one hour either side of midnight is midnight's offset.
  return Date.parse(`${date}T00:00:00${local(Date.parse(`${date}T06:00:00Z`)).offset}`);
}
