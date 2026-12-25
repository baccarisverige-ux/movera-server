// Types for transport.mjs so test/tools/loadtest_address.test.ts type-checks (tsconfig has no allowJs).
export function httpTransport(port: number, counter: object, options?: { timeoutMs?: number; address?: string }): {
  request(method: string, path: string, body: unknown, token: string | null, key?: string): Promise<{ status: number; json: unknown }>;
};
