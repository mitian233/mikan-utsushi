import { describe, expect, it } from "vitest";
import { nextWakeupAt, parseWakeupTime } from "../../src/agents/wakeup-time";

const now = Date.parse("2027-01-01T00:00:00.125Z");
const day = 86_400_000;

describe("parseWakeupTime", () => {
  it("uses the supplied timezone and checks the local date before applying the offset", () => {
    expect(parseWakeupTime({ time: "2028-02-29T00:15+08:00", repeat: "daily" }, now)).toEqual({
      at: Date.parse("2028-02-28T16:15:00Z"), interval: day,
    });
    expect(parseWakeupTime({ time: "2027-01-01T23:30:15.123-03:30", repeat: "weekly" }, now)).toEqual({
      at: Date.parse("2027-01-02T03:00:15.123Z"), interval: 7 * day,
    });
    expect(parseWakeupTime({ time: "2027-01-01T00:00:01Z" }, now)).toEqual({ at: now + 875, interval: null });
  });

  it("resolves a relative start once, independently of the repeat interval", () => {
    expect(parseWakeupTime({ delay_seconds: 1, repeat: "once" }, now)).toEqual({ at: now + 1_000, interval: null });
    expect(parseWakeupTime({ delay_seconds: 5, repeat: "interval", interval_seconds: 60 }, now)).toEqual({
      at: now + 5_000, interval: 60_000,
    });
  });

  it("rejects nonexistent dates, unclear timezones and times that have already arrived", () => {
    for (const time of [
      "2027-02-29T08:00+08:00", "2027-04-31T23:59-08:00", "2027-13-12T01:00Z", "2027-01-02T24:00Z",
      "2027-01-02T19:60Z", "2027-01-02T19:30:60Z", "2027-01-02T19:30+24:00", "2027-01-02T19:30-00:60",
      "2027-01-02T19:30", "2027-01-02", "2027-01-02T10:00+0800", "tomorrow", 42, null,
      "2027-01-01T08:00+08:00", "2027-01-01T00:00:00.125Z",
    ]) expect(parseWakeupTime({ time }, now), String(time)).toBeUndefined();
  });

  it("rejects missing, ambiguous, malformed, or overflowing schedules", () => {
    for (const args of [
      {}, { time: "2027-01-02T01:00Z", delay_seconds: 1 }, { time: null, delay_seconds: 1 },
      { delay_seconds: "10" }, { delay_seconds: 0 }, { delay_seconds: -1 }, { delay_seconds: 0.5 },
      { delay_seconds: Number.MAX_SAFE_INTEGER }, { delay_seconds: 8_640_000_000_000 },
      { delay_seconds: 1, repeat: null }, { delay_seconds: 1, repeat: "hourly" },
      { delay_seconds: 1, interval_seconds: 60 }, { delay_seconds: 1, repeat: "daily", interval_seconds: 60 },
      { delay_seconds: 1, repeat: "interval" }, { delay_seconds: 1, repeat: "interval", interval_seconds: 59 },
      { delay_seconds: 1, repeat: "interval", interval_seconds: 60.5 },
      { delay_seconds: 1, repeat: "interval", interval_seconds: "60" },
      { delay_seconds: 1, repeat: "interval", interval_seconds: 8_640_000_000_000 },
    ]) expect(parseWakeupTime(args, now), JSON.stringify(args)).toBeUndefined();
  });
});

describe("nextWakeupAt", () => {
  it("skips missed occurrences in one step without drifting or replaying an overdue batch", () => {
    expect(nextWakeupAt(now, day, now - 1)).toBe(now);
    expect(nextWakeupAt(now, day, now)).toBe(now + day);
    expect(nextWakeupAt(now, day, now + 3 * day - 1)).toBe(now + 3 * day);
    expect(nextWakeupAt(now, day, now + 3 * day)).toBe(now + 4 * day);
    expect(nextWakeupAt(now, 60_000, now + 300 * day + 987)).toBe(now + 300 * day + 60_000);
  });
});
