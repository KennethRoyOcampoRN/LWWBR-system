import { Router } from 'express';
import { resolvedRealtimeAdapterName } from '../adapters/realtime/index.js';
import { resolvedStorageAdapterName } from '../adapters/storage/index.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { prisma } from '../lib/prisma.js';

export const healthRouter = Router();

// For the sign-in page, which otherwise asks the database nothing until
// someone has typed a password (decision 112).
healthRouter.get(
  '/health/database',
  asyncHandler(async (_req, res) => {
    await prisma.$queryRaw`SELECT 1 AS ok`;
    res.status(200).json({ status: 'ok' });
  }),
);

// Deliberately does not touch the database or network — this reports
// which adapters *would* be used, not whether they're reachable. Adapter
// round-trip verification is a separate, explicit test (see
// test/adapters/*.roundtrip.test.ts) that requires a running local
// Supabase stack.
healthRouter.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    adapters: {
      realtime: resolvedRealtimeAdapterName(),
      storage: resolvedStorageAdapterName(),
    },
    timestamp: new Date().toISOString(),
  });
});
