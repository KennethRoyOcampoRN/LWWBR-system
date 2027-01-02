import { cpus } from 'node:os';
import type { PrismaClient } from '@prisma/client';

// When Postgres restarts, the connections Prisma already had are dead, and it
// finds that out one failed query at a time. A query not yet used on a
// connection doesn't even get the dead one thrown away: signing in failed for
// good until someone restarted this service (decision 111).
const isClosed = (error: unknown) => (error as { code?: unknown } | null)?.code === 'P1017';

// The most connections Prisma may have open: the URL's own connection_limit, or
// else its default of two for each processor core and one more. Read from the
// same setting Prisma reads, so that raising the limit can't leave dead
// connections behind (decision 112).
export function mostConnections(url = process.env.DATABASE_URL ?? '') {
  const limit = Number(/[?&]connection_limit=(\d+)/.exec(url)?.[1]);
  return limit || cpus().length * 2 + 1;
}

// Starting a transaction does throw a dead connection away. Enough are started
// at once, and held for a moment, to go through every connection.
const HELD_MS = 50;

async function dropDeadConnections(client: PrismaClient) {
  for (let round = 0; round < 5; round++) {
    const results = await Promise.allSettled(
      Array.from({ length: mostConnections() }, () => client.$transaction(() => new Promise((done) => setTimeout(done, HELD_MS)))),
    );
    if (!results.some((r) => r.status === 'rejected' && isClosed(r.reason))) return;
  }
}

// Returns what runs `work` and, if the connection turns out to be dead, runs it
// once more on a live one. Only for work that is safe to repeat: a write cut
// off half-way may have been saved.
export function createReconnect(client: PrismaClient) {
  let cleaning: Promise<void> | null = null;
  return async <T>(work: () => Promise<T>, isSafeToRepeat: () => boolean): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (!isClosed(error) || !isSafeToRepeat()) throw error;
      console.warn('The database closed its connections, probably because it restarted. Connecting again.');
      cleaning ??= dropDeadConnections(client).finally(() => (cleaning = null));
      await cleaning;
      return work();
    }
  };
}
