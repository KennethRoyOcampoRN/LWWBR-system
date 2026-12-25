import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, it } from 'vitest';
import { checkVoidReleasesPayment } from '../../helpers/voidedReceiptScenario.js';

// Against a real Postgres, because this path was broken from the day
// receipts were built and no mocked test noticed (decisions 62, 66).
// Skipped unless TEST_DATABASE_URL names a throwaway database that has had
// `prisma db push`. Never DATABASE_URL: this test leaves rows behind.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Voiding a receipt, on Postgres', () => {
  let disconnect: (() => Promise<void>) | undefined;
  afterAll(() => disconnect?.());

  it('gives the payment back', async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    const { prisma } = await import('../../../src/lib/prisma.js');
    disconnect = () => prisma.$disconnect();
    const { createApp } = await import('../../../src/app.js');
    const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');

    const tag = randomUUID().slice(0, 8);
    const role = await prisma.role.upsert({ where: { key: 'CASHIER' }, update: {}, create: { key: 'CASHIER', label: 'Cashier' } });
    const user = await prisma.user.create({
      data: { employeeCode: tag, fullName: 'Test Cashier', passwordHash: 'x', department: 'FRONT_OFFICE', roles: { create: { roleId: role.id } } },
    });
    const booking = await prisma.booking.create({
      data: {
        referenceNo: tag, guestName: 'Test Guest', source: 'WALK_IN', type: 'OVERNIGHT', status: 'CONFIRMED',
        arrivalDate: new Date(), startAt: new Date(), createdById: user.id,
      },
    });
    await prisma.folioCharge.create({
      data: {
        bookingId: booking.id, source: 'MISC', description: 'Room', qty: 1, unitPrice: 26000, amount: 26000,
        status: 'POSTED', postedById: user.id, postedAt: new Date(),
      },
    });

    const app = createApp();
    const cookie = `lwwbr_access=${signAccessToken(user.id)}`;
    await checkVoidReleasesPayment(
      (method, path, body) => request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body),
      booking.id,
    );
  });
});
