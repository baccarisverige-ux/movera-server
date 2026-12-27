import { DANGER_WORDS, dangerMatcher } from "./danger.js";
import { type AiClient, type Fact, realAi } from "./client.js";

/** Contract 0.18.323: what this server copy has for the support AI. Set once at start (main.ts), or by a test. */
/**
 * WAITS FOR THE OWNER: the page of general facts about how Movera works. Empty until he approves one: until then the AI has
 * only the ride's facts, and a chat without a ride can be asked about but not answered in full.
 */
const GENERAL_FACTS: readonly Fact[] = [];
type Parts = { client: AiClient | null; dangerous: (text: string) => boolean; hasList: boolean; general: readonly Fact[] };
const make = (client: AiClient | null, list: readonly string[], general: readonly Fact[]): Parts => ({ client, dangerous: dangerMatcher(list), hasList: list.length > 0, general });
let parts: Parts = make(null, DANGER_WORDS, GENERAL_FACTS);

export const supportAi = (): Parts => parts;
export function setSupportAi(given: { client: AiClient | null; danger?: readonly string[]; general?: readonly Fact[] } | null): void {
  parts = make(given?.client ?? null, given?.danger ?? DANGER_WORDS, given?.general ?? GENERAL_FACTS);
}
export const supportAiFromKey = (key: string | undefined): void => setSupportAi({ client: key?.trim() ? realAi(key.trim()) : null });
