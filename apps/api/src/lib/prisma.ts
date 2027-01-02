import { PrismaClient, type Prisma } from '@prisma/client';
import {
  isAudited,
  modelDelegateName,
  needsBeforeRead,
  redactSensitiveFields,
  resolveEntityId,
} from './auditExtension.js';
import { createReconnect } from './reconnect.js';
import { getRequestContext } from './requestContext.js';
import { AuditLogError } from './saveFailure.js';
import { currentTransaction, runInTransaction, type Transaction } from './transaction.js';

// Spec §4.4: every create/update/delete on a domain entity writes an
// AuditLog row — "implement it as Prisma middleware or a shared service
// wrapper, not by hand at each call site." This is the Prisma-extension
// route: every mutation through this client is captured automatically,
// so a future module can't forget to audit itself the way a per-call-site
// convention could be forgotten.
//
// Inside a transaction the log row is written in that transaction (decision
// 108). Written on a connection of its own, it outlived a change that was
// undone, and with `connection_limit=1` it waited for the connection the
// transaction was holding until both failed. Prisma doesn't hand an extension
// the transaction it runs in, so lib/transaction.ts carries it.

// Every raw query outside a transaction only reads.
const isRead = (operation: string) => /^(find|count|aggregate|groupBy|\$queryRaw)/.test(operation);

function createAuditedPrismaClient() {
  const plain = new PrismaClient();
  const reconnect = createReconnect(plain);
  const base = plain.$extends({
    name: 'reconnect',
    query: {
      $allOperations: ({ operation, args, query }) => reconnect(() => query(args), () => isRead(operation) && !currentTransaction()),
    },
  }) as unknown as PrismaClient; // The same methods; its own type is too deep for TypeScript.

  const client = base.$extends({
    name: 'auditLog',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!isAudited(model, operation)) {
            return query(args);
          }

          const transaction = currentTransaction();
          const db = transaction ?? base;
          let before: unknown;
          if (needsBeforeRead(operation) && args && typeof args === 'object' && 'where' in args) {
            // A read isn't audited, so this can't trigger the extension again.
            const delegate = (db as unknown as Record<string, { findUnique: (args: unknown) => Promise<unknown> }>)[
              modelDelegateName(model)
            ];
            before = await delegate?.findUnique({ where: args.where }).catch(() => undefined);
          }

          const after = await query(args);

          const entityId = resolveEntityId(after) ?? resolveEntityId(before);
          if (entityId) {
            const context = getRequestContext();
            // Awaited inline rather than fire-and-forget: a serverless
            // function can exit immediately after responding, which
            // would drop a background write. The extra latency on every
            // mutation is the accepted cost of spec §4.4 being a hard
            // requirement, not optional.
            await db.auditLog
              .create({
                data: {
                  actorId: context.actorId,
                  action: operation.toUpperCase(),
                  entity: model,
                  entityId,
                  ...(before !== undefined
                    ? { before: redactSensitiveFields(before) as Prisma.InputJsonValue }
                    : {}),
                  ...(after !== undefined && after !== null
                    ? { after: redactSensitiveFields(after) as Prisma.InputJsonValue }
                    : {}),
                  ip: context.ip,
                  userAgent: context.userAgent,
                },
              })
              .catch((error: unknown) => {
                throw new AuditLogError(!transaction, error);
              });
          }

          return after;
        },
      },
    },
  });
  return { client, reconnect };
}

// Module singleton guarded against hot-reload creating duplicate clients
// during local `tsx watch` dev — see spec §3.1 ("assume every request is a
// cold start; keep the Prisma client a module singleton guarded for
// hot-reload"). In a real serverless cold start this simply runs once.
type AuditedClient = ReturnType<typeof createAuditedPrismaClient>['client'];

// While `$transaction(async (tx) => ...)` runs, everything it calls is part of
// it, including code that uses `prisma` and code that starts a transaction
// itself. So a service can be called from inside another's transaction: its
// writes are undone with the rest, it sees what the transaction has written,
// and nothing waits for a second connection (decision 108).
function joinTransactions({ client, reconnect }: ReturnType<typeof createAuditedPrismaClient>): AuditedClient {
  const start = client.$transaction.bind(client) as (work: unknown, options?: unknown) => Promise<unknown>;
  const $transaction = (work: unknown, options?: unknown) => {
    const current = currentTransaction();
    if (typeof work !== 'function') {
      if (current) throw new Error('Inside a transaction, use $transaction(async (tx) => ...) and not a list.');
      return start(work, options);
    }
    if (current) return work(current);
    let hasBegun = false;
    const begin = (tx: Transaction) => {
      hasBegun = true;
      return runInTransaction(tx, () => work(tx));
    };
    return reconnect(() => start(begin, options), () => !hasBegun);
  };
  return new Proxy(client, {
    get(target, name) {
      if (name === '$transaction') return $transaction;
      const current = currentTransaction();
      const source = current && name in current ? current : target;
      return Reflect.get(source, name, source);
    },
  });
}

const globalForPrisma = globalThis as unknown as { prisma?: AuditedClient };

export const prisma = globalForPrisma.prisma ?? joinTransactions(createAuditedPrismaClient());

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
