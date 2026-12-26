import { afterAll, expect } from "vitest";

/** The support AI is only ever a fake in the tests: a call to the real address is stopped here and fails its file. */
const calls: string[] = [];
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (/(^|\.)anthropic\.com$/i.test(new URL(url, "http://local.test").hostname)) {
    calls.push(url);
    return Promise.reject(new Error("A test called the real AI address."));
  }
  return real(input, init);
};
afterAll(() => expect(calls).toEqual([]));
