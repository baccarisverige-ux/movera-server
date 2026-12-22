import type { FastifyInstance } from "fastify";
import type { Db } from "../db/db.js";
import type { IdentityProvider } from "./provider.js";

export type IdentityDeps = { db: Db; jwtSecret: string; provider: IdentityProvider | null; clock?: () => Date };

export async function identityRoutes(_app: FastifyInstance, _deps: IdentityDeps): Promise<void> {}
