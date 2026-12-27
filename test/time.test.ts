import { expect, test } from "vitest";
import { dayStart, localDate, localIso } from "../src/time.js";

const iso = (ms: number) => new Date(ms).toISOString();

test("shows Chicago time with its offset, winter and summer", () => {
  expect(localIso(Date.parse("2026-12-26T19:36:09Z"))).toBe("2026-12-26T13:36:09-06:00");
  expect(localIso(Date.parse("2026-07-01T04:59:59Z"))).toBe("2026-06-30T23:59:59-05:00");
  expect(localDate(Date.parse("2026-07-01T04:59:59Z"))).toBe("2026-06-30");
});

test.each([
  ["a winter day", "2026-12-27T03:00:00Z", "2026-12-26T06:00:00.000Z", "2026-12-27T06:00:00.000Z"],
  ["the day clocks go forward", "2026-03-08T20:00:00Z", "2026-03-08T06:00:00.000Z", "2026-03-09T05:00:00.000Z"],
  ["the day clocks go back", "2026-11-01T20:00:00Z", "2026-11-01T05:00:00.000Z", "2026-11-02T06:00:00.000Z"],
  ["just after midnight", "2026-12-26T06:00:00Z", "2026-12-26T06:00:00.000Z", "2026-12-27T06:00:00.000Z"],
])("finds midnight on %s", (_, now, today, tomorrow) => {
  expect(iso(dayStart(Date.parse(now)))).toBe(today);
  expect(iso(dayStart(Date.parse(now), 1))).toBe(tomorrow);
});
