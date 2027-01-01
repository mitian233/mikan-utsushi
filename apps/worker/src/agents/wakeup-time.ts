const DAY_MS = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function parseWakeupTime(
  args: Record<string, unknown>, now: number,
): { at: number; interval: number | null } | undefined {
  const { time, delay_seconds: delay, repeat = "once", interval_seconds: seconds } = args;
  let at: number;
  if (time !== undefined) {
    if (delay !== undefined || typeof time !== "string" || !TIMESTAMP.test(time)) return;
    at = Date.parse(time);
    // Date.parse silently rolls e.g. February 30 into March. Check the date before the offset.
    const date = time.slice(0, 10);
    if (!Number.isFinite(at) || new Date(date).toISOString().slice(0, 10) !== date) return;
  } else {
    if (typeof delay !== "number" || !Number.isSafeInteger(delay) || delay <= 0) return;
    at = now + delay * 1000;
  }
  if (!(at > now) || at > MAX_DATE_MS) return;

  if (repeat !== "interval" && seconds !== undefined) return;
  let interval: number | null;
  switch (repeat) {
    case "once": interval = null; break;
    case "daily": interval = DAY_MS; break;
    case "weekly": interval = 7 * DAY_MS; break;
    case "interval":
      if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 60) return;
      interval = seconds * 1000;
      break;
    default: return;
  }
  if (interval !== null && at + interval > MAX_DATE_MS) return;
  return { at, interval };
}

export function nextWakeupAt(at: number, interval: number, now: number): number {
  return now < at ? at : now + (interval - (now - at) % interval);
}
