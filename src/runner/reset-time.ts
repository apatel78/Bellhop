const DAY = 24 * 60 * 60 * 1000;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Reads the time from messages like "resets 3:45pm", "resets Mon 12:00am" or "resets Jan 2, 9am".
 * Job containers run on UTC, so the time is UTC. Returns undefined if there is none.
 */
export function parseReset(text: string, now: number): number | undefined {
  const match = /resets (?:at )?(?:([a-z]{3})[a-z]*(?: (\d{1,2}))?,? (?:at )?)?(\d{1,2})(?::(\d\d))? ?([ap])m/i.exec(text);
  if (!match) return undefined;
  const [, word = "", date, hour, minute = "0", half] = match;
  const time = (((Number(hour) % 12) + (half!.toLowerCase() === "p" ? 12 : 0)) * 60 + Number(minute)) * 60_000;
  const today = new Date(now);

  if (date) {
    const month = MONTHS.indexOf(word.toLowerCase());
    if (month < 0) return undefined;
    const at = Date.UTC(today.getUTCFullYear(), month, Number(date)) + time;
    return at > now ? at : Date.UTC(today.getUTCFullYear() + 1, month, Number(date)) + time;
  }

  let at = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) + time;
  if (word) {
    const weekday = DAYS.indexOf(word.toLowerCase());
    if (weekday < 0) return undefined;
    at += ((weekday - today.getUTCDay() + 7) % 7) * DAY;
    return at > now ? at : at + 7 * DAY;
  }
  return at > now ? at : at + DAY;
}
