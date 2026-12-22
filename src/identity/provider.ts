import type { FrameLabel, Step } from "./words.js";

/**
 * Who looks at the face, in two steps, so another service can take the place of our own ring without new words in the
 * contract. The judge says what it SEES as yes/no facts; the rules (three tries, support, a person approves) stay in
 * service.ts. No score crosses this interface, so none can be stored or logged behind it. How a real judge is handed the
 * ID photo and the profile photo is decided with that judge.
 */
export type Challenge = { sessionId: string; steps: readonly Step[] };
export type Frame = { step: FrameLabel; bytes: Buffer };
/** The frames in the order they were taken; `step` is only what the phone says it shows. */
export type Submission = { providerSessionId: string; sessionId: string; steps: readonly Step[]; frames: readonly Frame[]; attestation: string };

export type Judgement =
  /** It could not say: never counted against the driver. */
  | { answered: false }
  | {
      answered: true;
      /** The token is real: our own app on a real phone, made for this session id. */
      attested: boolean;
      live: boolean;
      /** Every frame shows the same face. */
      sameFace: boolean;
      /** The turns seen, in order. */
      turns: readonly Step[];
      idPhoto: "match" | "mismatch";
      profilePhoto: "match" | "mismatch";
    };

export interface IdentityProvider {
  readonly name: string;
  startChallenge(challenge: Challenge): Promise<{ providerSessionId: string }>;
  judge(submission: Submission): Promise<Judgement>;
}

/**
 * The stand-in: it never looks at a picture and calls no one. All is well, and the turns are the ones the phone claims. It
 * must never decide about a real person: app.ts gives it to development and staging only, never to production.
 */
export function standInProvider(): IdentityProvider {
  return {
    name: "stand_in",
    startChallenge: async ({ sessionId }) => ({ providerSessionId: `stand-in-${sessionId}` }),
    judge: async ({ frames }) => ({ answered: true, attested: true, live: true, sameFace: true, turns: frames.flatMap((f) => (f.step === "front" ? [] : [f.step])), idPhoto: "match", profilePhoto: "match" }),
  };
}
