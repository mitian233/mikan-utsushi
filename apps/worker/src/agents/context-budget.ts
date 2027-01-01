import type { ModelMessage, ModelToolDefinition } from "@mikan-utsushi/model-provider";
import { renderContext, textOnly, type ContextSnapshot } from "./context";
export { textOnly };

// Approximate mixed-language input without a model-specific tokenizer.
// Count ASCII at ~3 characters/token, other text at ~1 token/character.
function estimate(value: unknown): number {
  const text = JSON.stringify(value);
  let units = 0;
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 1 : 3;
  return Math.ceil(units / 3);
}

export function fitContext(snapshot: ContextSnapshot, tail: ModelMessage[], tools: ModelToolDefinition[], limit: number) {
  const budget = Math.floor(limit * 0.9);
  const continuation = tail.map(textOnly);
  const fixed = estimate(tools) + estimate(continuation);
  const count = Array.isArray(snapshot) ? 0 : snapshot.history.length;
  function candidate(removed: number) {
    const head = renderContext(snapshot, removed);
    const messages = [...head, ...continuation];
    let estimatedTokens = fixed + estimate(head);
    for (const message of head) {
      if (Array.isArray(message.content)) {
        estimatedTokens += 1024 * message.content.filter(part => part.type === "image_url").length;
      }
    }
    return { messages, estimatedTokens, removed };
  }

  const full = candidate(0);
  if (full.estimatedTokens <= budget || !count) return full;
  // Find the shortest removable prefix without repeatedly scanning every
  // message for each possible cut. Required input always stays intact.
  let low = 1, high = count;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (candidate(mid).estimatedTokens > budget) low = mid + 1;
    else high = mid;
  }
  return candidate(low);
}
