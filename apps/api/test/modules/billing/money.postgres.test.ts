import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { checkDiscountReachesBalance } from '../../helpers/discountScenario.js';
import { checkPaymentVerification } from '../../helpers/paymentVerificationScenario.js';
import { checkVoidReleasesPayment, type Call } from '../../helpers/voidedReceiptScenario.js';

// Money paths against a real Postgres, because twice now one was broken
// from the day it was built and no mocked test noticed (decisions 62, 66).
// Skipped unless TEST_DATABASE_URL names a throwaway database that has had
// `prisma db push`. Never DATABASE_URL: these tests leave rows behind.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Money paths, on Postgres', () => {
  let prisma: Awaited<typeof import('../../../src/lib/prisma.js')>['prisma'];
  let as: (userId: string) => Call;
  let cashierId: string;
  let managerId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.DIRECT_URL = url;
    ({ prisma } = await import('../../../src/lib/prisma.js'));
    const { createApp } = await import('../../../src/app.js');
    const { signAccessToken } = await import('../../../src/modules/auth/tokens.js');
    const app = createApp();
    as = (userId) => (method, path, body) => request(app)[method](`/api/v1${path}`).set('Cookie', `lwwbr_access=${signAccessToken(userId)}`).send(body);
    const person = async (key: string, department: 'FRONT_OFFICE' | 'MANAGEMENT') => {
      const role = await prisma.role.upsert({ where: { key }, update: {}, create: { key, label: key } });
      const user = await prisma.user.create({
        data: { employeeCode: randomUUID().slice(0, 8), fullName: `Test ${key}`, passwordHash: 'x', mustChangePassword: false, department, roles: { create: { roleId: role.id } } },
      });
      return user.id;
    };
    cashierId = await person('CASHIER', 'FRONT_OFFICE');
    managerId = await person('RESORT_MANAGER', 'MANAGEMENT');
  });
  afterAll(() => prisma?.$disconnect());

  async function bookingCharged(amount: number) {
    const booking = await prisma.booking.create({
      data: {
        referenceNo: randomUUID().slice(0, 8), guestName: 'Test Guest', source: 'WALK_IN', type: 'OVERNIGHT', status: 'CONFIRMED',
        arrivalDate: new Date(), startAt: new Date(), createdById: cashierId,
      },
    });
    await prisma.folioCharge.create({
      data: { bookingId: booking.id, source: 'MISC', description: 'Room', qty: 1, unitPrice: amount, amount, status: 'POSTED', postedById: cashierId, postedAt: new Date() },
    });
    return booking.id;
  }

  it('voiding a receipt gives its payment back', async () => {
    await checkVoidReleasesPayment(as(cashierId), await bookingCharged(26000));
  });

  it('a non-cash payment pays like cash once a manager verifies it', async () => {
    await checkPaymentVerification(as(cashierId), as(managerId), await bookingCharged(5000));
  });
  it('a discount reduces what the guest owes', async () => {
    await checkDiscountReachesBalance(as(cashierId), await bookingCharged(20000));
  });
});
