import { cutReason } from "../notifications/refundDriverNotice.js";

/**
 * L-PUSH-LONG-NOTE: Apple and Firebase refuse a push over 4,096 bytes, so a long note was never pushed. Only the push is
 * cut; the bell row keeps every word. A cut never falls inside an emoji, a flag or a letter with its accent.
 */
export const PUSH_MAX_BYTES = 4096;
/** A note an admin typed: at most this many characters of the push, the "…" counted (as a message from Movera). */
const NOTE_PUSH_MAX = 300;

/** The push body of a notice. A row that holds a typed note (data.note: documents and cars, also a fleet's) is cut. */
export function pushBody(row: { body: string; data: Record<string, unknown> | null }): string {
  if (typeof row.data?.["note"] !== "string" || cutReason(row.body, NOTE_PUSH_MAX) === row.body) return row.body;
  return cutReason(row.body, NOTE_PUSH_MAX - 1);
}

/** The longest start of `text` that fits, with "…"; `text` itself when it fits. */
function longest(text: string, fits: (text: string) => boolean): string {
  if (fits(text)) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cutReason(text, middle))) low = middle;
    else high = middle - 1;
  }
  return cutReason(text, low);
}

/**
 * The last guard: the message `build` makes stays within PUSH_MAX_BYTES, whatever the text. It measures the whole
 * Firebase message, which holds the body more often than what Apple gets. The body is cut first, then the title.
 */
export function fitPush<M extends { title: string; body: string }, B>(message: M, build: (message: M) => B): B {
  const fits = (m: M) => Buffer.byteLength(JSON.stringify(build(m)), "utf8") <= PUSH_MAX_BYTES;
  if (fits(message)) return build(message);
  const body = longest(message.body, (text) => fits({ ...message, body: text }));
  return build({ ...message, body, title: longest(message.title, (title) => fits({ ...message, body, title })) });
}
