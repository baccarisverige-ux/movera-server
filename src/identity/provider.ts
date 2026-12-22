/**
 * Who looks at the face. The server only ever hears an outcome: no picture, no score and no reason cross this interface,
 * so none can be stored or logged by the code behind it. A real provider (job 33: waits for the account) implements the
 * same two calls; how it is handed the ID photo and the profile photo is decided with that provider.
 */
export type IdentityOutcome =
  /** A live person who matches his ID. `profilePhoto`: does the same face match the profile photo? */
  | { outcome: "passed"; profilePhoto: "match" | "mismatch" }
  /** Not live, or not the person on the ID. */
  | { outcome: "failed" }
  /** The provider could not say: never counted against the driver. */
  | { outcome: "no_answer" };

export interface IdentityProvider {
  readonly name: string;
  createSession(): Promise<{ providerSessionId: string }>;
  readResult(providerSessionId: string): Promise<IdentityOutcome>;
}

/**
 * The stand-in: no camera, no face, no network. It answers what `answer` says (always "passed" by default), so it must
 * never decide about a real person: app.ts gives it to development and staging only, never to production.
 */
export function standInProvider(answer: () => IdentityOutcome = () => ({ outcome: "passed", profilePhoto: "match" })): IdentityProvider {
  let count = 0;
  return {
    name: "stand_in",
    createSession: async () => ({ providerSessionId: `stand-in-${++count}` }),
    readResult: async () => answer(),
  };
}
