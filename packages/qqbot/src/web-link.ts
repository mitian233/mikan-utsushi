export function webLink(value: unknown, state?: { truncated?: true }): string | undefined {
  if (typeof value !== "string") return;
  if (value.length > 1024) {
    if (state) state.truncated = true;
    return;
  }
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
    for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
      for (const key of params.keys()) {
        if (/token$|^(authorization|api[_-]?key)$/i.test(key)) return;
      }
    }
    return value;
  } catch {
    return;
  }
}
