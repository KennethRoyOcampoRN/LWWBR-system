import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrismaClient } from '@prisma/client';

// The transaction the running code is part of (decision 108). In a file of its
// own so that tests replacing lib/prisma.ts still have the real one.
export type Transaction = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];
const storage = new AsyncLocalStorage<Transaction>();

export const currentTransaction = () => storage.getStore();

// A query starts only when it is awaited, so `work` is awaited in here.
export const runInTransaction = <T>(tx: Transaction, work: () => Promise<T>): Promise<T> => storage.run(tx, async () => await work());

// For anything that locks rows, or must be saved with what its caller saves.
// Outside a transaction a lock is let go the moment it is taken: the code
// reads right, the tests pass, and two people get the same room (decision 109).
export function requireTransaction(what: string) {
  if (!currentTransaction()) throw new Error(`${what} was called outside a transaction, where it protects nothing.`);
}
