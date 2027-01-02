// The row saying who made a change could not be written. Not an ApiError: code
// that carries on after a refusal (tryAutoPostRoomCharge) must not carry on
// after this.
export class AuditLogError extends Error {
  // Outside a transaction the change itself was saved before this failed.
  constructor(readonly mayBeSaved: boolean, cause: unknown) {
    super(`Audit log not written: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'AuditLogError';
  }
}

// Postgres's own code for a full disk, in the message of whichever error
// Prisma wraps it in.
const isDiskFull = (error: unknown) => error instanceof Error && error.name.startsWith('Prisma') && /\b53100\b/.test(error.message);

// The database stopped or is still starting, or closed the connection under a
// write that can't be repeated (decision 112).
const isDatabaseDown = (error: unknown) =>
  error instanceof Error && (error.name === 'PrismaClientInitializationError' || ['P1001', 'P1002', 'P1017'].includes((error as { code?: string }).code ?? ''));

// What the person at the desk is told when a save fails for a reason they can
// act on, or null. A full disk stops whichever write needs room first, which
// is not always the audit log (decision 109).
export function explainSaveFailure(error: unknown): { status: number; code: string; message: string } | null {
  const isAudit = error instanceof AuditLogError;
  const isFull = isDiskFull(isAudit ? error.cause : error);
  if (isDatabaseDown(error)) {
    return {
      status: 503,
      code: 'DATABASE_DOWN',
      message: "The resort's main computer is on, but its database is not answering. It may still be starting, so wait a minute. If you were saving something, reload the page and check whether it went through before trying again. If this lasts more than a few minutes, tell the system admin.",
    };
  }
  if (!isAudit && !isFull) return null;
  const outcome = isAudit && error.mayBeSaved ? 'This may already be saved, so reload the page and check before doing it again.' : 'This was not saved.';
  return isFull
    ? { status: 507, code: 'DISK_FULL', message: `${outcome} The resort's main computer has run out of disk space. Trying again won't help until someone frees up space on it. Tell the system admin now.` }
    : { status: 500, code: 'AUDIT_LOG_FAILED', message: `${outcome} The system could not record who did it. If this happens twice, stop and tell the system admin.` };
}
