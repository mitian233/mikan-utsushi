const UTC8 = 8 * 3_600_000;

export function localTime(at: number): string {
  return new Date(at + UTC8).toISOString().slice(0, 19) + "+08:00";
}

type Clock = "发言时间" | "下条回复时间" | "当前时间" | "计划时间";

export function timeMarker(clock: Clock, at?: number | null): string {
  // Legacy rows may lack a platform timestamp. Never invent a time for them.
  if (at == null || !Number.isFinite(at) || at <= 0 || at + UTC8 >= Date.UTC(10000, 0)) return "";
  return "【" + clock + " " + localTime(at) + "】";
}

// Only the exact clock labels supplied with model input (and adjacent scene tags) are metadata.
const TIME_MARKER = /(?:(?:\[群聊\](?:\[@你\])?|\[私聊\])\s*)?【(?:发言时间|下条回复时间|当前时间|计划时间) \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00】(?:\s*(?:\[群聊\](?:\[@你\])?|\[私聊\]))?/g;

export function withoutTimeMarkers(content: string): string {
  if (!content.includes("时间 ")) return content;
  return content.split("\n").flatMap(line => {
    const body = line.replace(TIME_MARKER, "");
    if (body === line) return [line];
    return body.trim() ? [body.trim()] : [];
  }).join("\n");
}
