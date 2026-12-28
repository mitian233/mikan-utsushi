import { DEFAULT_CHARACTER_CARD, type CharacterCard } from "./character-card";
import protocol from "./runtime-protocol.md";

export * from "./character-card";
export { selectLoreEntries } from "./lore";
export const RUNTIME_PROTOCOL = protocol.trim();

export function composeSystemPrompt(protocol: string, card: CharacterCard): string {
  return [protocol.trim(), card.corePersona.trim()].join("\n\n");
}

export const SYSTEM_PROMPT = composeSystemPrompt(RUNTIME_PROTOCOL, DEFAULT_CHARACTER_CARD);
