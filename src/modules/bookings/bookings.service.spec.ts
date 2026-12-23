import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { MailService } from '../mail/mail.service';
import {
  ChargeType,
  StatusType as PartyStatus,
} from '../parties/schemas/party.schema';
import {
  CreatePedxoCheckoutPayload,
  PedxoCheckoutSession,
  PedxoService,
} from '../pedxo/pedxo.service';
import {
  ChargeType as PropertyChargeType,
  StatusType as PropertyStatus,
} from '../property/schemas/property.schema';
import { BookingsService, nigeriaDateTime } from './bookings.service';
import { BookingStatus } from './schemas/booking-status';

type TicketDoc = {
  name: string;
  email: string;
  code?: string;
  checked_in_at?: Date;
};
type DocRecord = Record<string, unknown> & {
  _id: Types.ObjectId;
  status?: BookingStatus | PartyStatus | PropertyStatus;
  hold_expires_at?: Date;
  guests?: number;
  tickets?: TicketDoc[];
  ticket_name?: string;
  ticket_names?: string[];
  checkout_session_id?: string;
  merchant_order_id?: string;
  payment_reference?: string;
  payment_status?: string;
  last_payment_error?: string;
  title?: string;
  start_at?: Date;
  end_at?: Date;
  charge_type?: string;
  days?: number;
};

interface WrappedDoc extends DocRecord {
  toObject: () => DocRecord;
  save: jest.Mock<Promise<WrappedDoc>, []>;
}

interface BookingResult extends Record<string, unknown> {
  _id: Types.ObjectId;
  status: BookingStatus;
  checkout_session_id?: string;
  checkout_url?: string;
  hold_expires_at?: Date;
  tickets: TicketDoc[];
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc === null || acc === undefined || typeof acc !== 'object') {
      return undefined;
    }
    return (acc as Record<string, unknown>)[key];
  }, obj);
}

function cmpVal(a: unknown, b: unknown): number {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (a instanceof Types.ObjectId && b instanceof Types.ObjectId) {
    return a.toHexString().localeCompare(b.toHexString());
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
  return 0;
}

function eqVal(a: unknown, b: unknown): boolean {
  if (a instanceof Types.ObjectId || b instanceof Types.ObjectId) {
    return String(a) === String(b);
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  return a === b;
}

function matchesCondition(value: unknown, cond: unknown): boolean {
  if (
    cond &&
    typeof cond === 'object' &&
    !(cond instanceof Date) &&
    !(cond instanceof Types.ObjectId) &&
    !Array.isArray(cond)
  ) {
    const condObj = cond as Record<string, unknown>;
    const ops = Object.keys(condObj);
    if (ops.some((k) => k.startsWith('$'))) {
      for (const op of ops) {
        const target = condObj[op];
        if (
          op === '$gt' &&
          !(value !== undefined && value !== null && cmpVal(value, target) > 0)
        ) {
          return false;
        }
        if (
          op === '$lt' &&
          !(value !== undefined && value !== null && cmpVal(value, target) < 0)
        ) {
          return false;
        }
        if (
          op === '$lte' &&
          !(value !== undefined && value !== null && cmpVal(value, target) <= 0)
        ) {
          return false;
        }
        if (op === '$ne' && eqVal(value, target)) {
          return false;
        }
        if (
          op === '$in' &&
          !(Array.isArray(target) && target.some((item) => eqVal(value, item)))
        ) {
          return false;
        }
        if (op === '$exists') {
          const exists = value !== undefined;
          if (Boolean(target) !== exists) return false;
        }
        if (op === '$type') {
          if (target === 'string' && typeof value !== 'string') return false;
        }
        if (op === '$elemMatch') {
          const elemFilter = target as Record<string, unknown>;
          if (
            !Array.isArray(value) ||
            !value.some((el) =>
              typeof el === 'object' && el !== null
                ? matchesFilter(el as Record<string, unknown>, elemFilter)
                : matchesCondition(el, elemFilter),
            )
          ) {
            return false;
          }
        }
      }
      return true;
    }
  }
  if (Array.isArray(value)) {
    return value.some((el) => eqVal(el, cond));
  }
  return eqVal(value, cond);
}

function matchesFilter(
  doc: Record<string, unknown>,
  filter: Record<string, unknown>,
): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (
        !Array.isArray(cond) ||
        !cond.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))
      ) {
        return false;
      }
      continue;
    }
    if (key === '$and') {
      if (
        !Array.isArray(cond) ||
        !cond.every((sub) => matchesFilter(doc, sub as Record<string, unknown>))
      ) {
        return false;
      }
      continue;
    }
    if (key === 'tickets.code') {
      const tickets = Array.isArray(doc.tickets)
        ? (doc.tickets as Array<Record<string, unknown>>)
        : [];
      if (!tickets.some((t) => matchesCondition(t.code, cond))) {
        return false;
      }
      continue;
    }
    const val = getPath(doc, key);
    if (!matchesCondition(val, cond)) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc: DocRecord, update: Record<string, unknown>) {
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(
      update.$set as Record<string, unknown>,
    )) {
      if (k === 'tickets.$.checked_in_at' && Array.isArray(doc.tickets)) {
        const pending = doc.tickets.find((t) => t.checked_in_at == null);
        if (pending && v instanceof Date) pending.checked_in_at = v;
      } else {
        doc[k] = v;
      }
    }
  }
  if (update.$unset && typeof update.$unset === 'object') {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
}

function createCollectionMock(initial: DocRecord[] = []) {
  const docs: DocRecord[] = [...initial];

  const wrapDoc = (doc: DocRecord): WrappedDoc => {
    const wrapped = doc as WrappedDoc;
    wrapped.toObject = () => ({ ...doc });
    wrapped.save = jest.fn(() => {
      const idx = docs.findIndex((d) => eqVal(d._id, doc._id));
      if (idx >= 0) {
        docs[idx] = doc;
      } else {
        docs.push(doc);
      }
      return Promise.resolve(wrapped);
    });
    return wrapped;
  };

  interface MockQuery<T> {
    select: jest.Mock<MockQuery<T>, unknown[]>;
    populate: jest.Mock<MockQuery<T>, unknown[]>;
    sort: jest.Mock<MockQuery<T>, unknown[]>;
    lean: jest.Mock<MockQuery<T>, unknown[]>;
    exec: jest.Mock<Promise<T>, []>;
  }

  const makeQuery = <T>(result: T): MockQuery<T> => {
    const q: MockQuery<T> = {
      select: jest.fn(() => q),
      populate: jest.fn(() => q),
      sort: jest.fn(() => q),
      lean: jest.fn(() => q),
      exec: jest.fn(() => Promise.resolve(result)),
    };
    return q;
  };

  function ModelMock(data: Record<string, unknown>): WrappedDoc {
    const doc: DocRecord = {
      _id: new Types.ObjectId(),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    };
    return wrapDoc(doc);
  }

  ModelMock.docs = docs;
  ModelMock.find = jest.fn((filter: Record<string, unknown> = {}) => {
    const found = docs.filter((d) => matchesFilter(d, filter)).map(wrapDoc);
    return makeQuery(found);
  });
  ModelMock.findOne = jest.fn((filter: Record<string, unknown> = {}) => {
    const found = docs.find((d) => matchesFilter(d, filter));
    return makeQuery(found ? wrapDoc(found) : null);
  });
  ModelMock.findById = jest.fn((id: unknown) => {
    const found = docs.find((d) => eqVal(d._id, id));
    return makeQuery(found ? wrapDoc(found) : null);
  });
  ModelMock.exists = jest.fn((filter: Record<string, unknown>) => {
    const found = docs.find((d) => matchesFilter(d, filter));
    return Promise.resolve(found ? { _id: found._id } : null);
  });
  ModelMock.deleteOne = jest.fn((filter: Record<string, unknown>) => ({
    exec: jest.fn(() => {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx >= 0) docs.splice(idx, 1);
      return Promise.resolve({ deletedCount: idx >= 0 ? 1 : 0 });
    }),
  }));
  ModelMock.findOneAndUpdate = jest.fn(
    (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: { new?: boolean },
    ) => {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      let res: WrappedDoc | null = null;
      if (idx >= 0) {
        const before: DocRecord = { ...docs[idx] };
        applyUpdate(docs[idx], update);
        res = wrapDoc(options?.new ? docs[idx] : before);
      }
      return makeQuery(res);
    },
  );
  ModelMock.aggregate = jest.fn((pipeline: Array<Record<string, unknown>>) => {
    const match = (pipeline[0]?.$match as Record<string, unknown>) ?? {};
    const matched = docs.filter((d) => matchesFilter(d, match));
    if (pipeline.some((stage) => '$unwind' in stage)) {
      const counts = new Map<string, number>();
      for (const d of matched) {
        const names: string[] =
          Array.isArray(d.ticket_names) && d.ticket_names.length
            ? d.ticket_names.filter(
                (n): n is string => typeof n === 'string' && n !== '',
              )
            : typeof d.ticket_name === 'string' && d.ticket_name !== ''
              ? [d.ticket_name]
              : [];
        for (const name of names) {
          const key = name.toLowerCase();
          counts.set(key, (counts.get(key) ?? 0) + (d.guests ?? 0));
        }
      }
      return Promise.resolve(
        Array.from(counts.entries()).map(([id, guests]) => ({
          _id: id,
          guests,
        })),
      );
    }
    const total = matched.reduce((sum, d) => sum + (d.guests ?? 0), 0);
    return Promise.resolve(
      matched.length ? [{ _id: null, guests: total }] : [],
    );
  });

  return ModelMock;
}

describe('BookingsService (Pedxo Checkout Integration)', () => {
  jest.setTimeout(15000);
  const hostId = new Types.ObjectId();
  const guestId = new Types.ObjectId();
  const otherGuestId = new Types.ObjectId();

  let partyBookingModel: ReturnType<typeof createCollectionMock>;
  let propertyBookingModel: ReturnType<typeof createCollectionMock>;
  let partyModel: ReturnType<typeof createCollectionMock>;
  let propertyModel: ReturnType<typeof createCollectionMock>;
  let userModel: ReturnType<typeof createCollectionMock>;
  let mailService: { sendAll: jest.Mock };
  let pedxoService: {
    isConfigured: jest.Mock;
    createCheckoutSession: jest.Mock<
      Promise<PedxoCheckoutSession>,
      [CreatePedxoCheckoutPayload]
    >;
    getCheckoutSession: jest.Mock<Promise<PedxoCheckoutSession>, [string]>;
    cancelCheckoutSession: jest.Mock;
    verifyWebhookSignature: jest.Mock;
  };
  let service: BookingsService;

  const makeParty = (overrides: Record<string, unknown> = {}): DocRecord => ({
    _id: new Types.ObjectId(),
    ownerId: hostId,
    title: 'Neon Rooftop Night',
    location: 'Lagos',
    status: PartyStatus.PUBLISHED,
    visibility: 'public',
    guest_capacity: 5,
    charge_type: ChargeType.PERSON,
    booking_setting: 'instant',
    is_ticket_sales: 'true',
    price: 25,
    ticket_options: [{ name: 'VIP', price: 50, available: 3 }],
    images: ['https://cdn.test/party.jpg'],
    party_rules: 'No flash',
    start_date: new Date(Date.now() + 3 * 86_400_000),
    end_date: new Date(Date.now() + 3 * 86_400_000),
    expires_at: new Date(Date.now() + 4 * 86_400_000),
    ...overrides,
  });

  const makeProperty = (
    overrides: Record<string, unknown> = {},
  ): DocRecord => ({
    _id: new Types.ObjectId(),
    ownerId: hostId,
    title: 'Lekki Glass Loft',
    location: 'Lekki',
    status: PropertyStatus.PUBLISHED,
    visibility: 'public',
    guest_capacity: 6,
    charge_type: PropertyChargeType.HOUR,
    booking_setting: 'instant',
    price: 40,
    blocked_dates: [],
    images: ['https://cdn.test/home.jpg'],
    ...overrides,
  });

  const makeSession = (
    overrides: Partial<PedxoCheckoutSession> = {},
  ): PedxoCheckoutSession => ({
    id: 'sess_abc_1',
    merchant_order_id: 'party_1_1',
    usd_amount_minor: 5000,
    description: 'Neon Rooftop Night',
    items: [{ name: 'Neon Rooftop Night', quantity: 2 }],
    status: 'pending',
    expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    success_url: 'http://localhost:5173/pay/return?result=success',
    cancel_url: 'http://localhost:5173/pay/return?result=cancelled',
    checkout_url: 'http://localhost:5174/checkout?session=sess_abc_1',
    ...overrides,
  });

  beforeEach(() => {
    partyBookingModel = createCollectionMock();
    propertyBookingModel = createCollectionMock();
    partyModel = createCollectionMock();
    propertyModel = createCollectionMock();
    userModel = createCollectionMock([
      {
        _id: guestId,
        firstName: 'Ada',
        lastName: 'Okafor',
        email: 'ada@example.com',
      },
      {
        _id: otherGuestId,
        firstName: 'Tunde',
        lastName: 'Bello',
        email: 'tunde@example.com',
      },
      {
        _id: hostId,
        firstName: 'Host',
        lastName: 'Owner',
        email: 'host@example.com',
      },
    ]);
    mailService = { sendAll: jest.fn().mockResolvedValue(undefined) };
    pedxoService = {
      isConfigured: jest.fn().mockReturnValue(true),
      createCheckoutSession: jest.fn<
        Promise<PedxoCheckoutSession>,
        [CreatePedxoCheckoutPayload]
      >(),
      getCheckoutSession: jest.fn<Promise<PedxoCheckoutSession>, [string]>(),
      cancelCheckoutSession: jest.fn().mockResolvedValue(null),
      verifyWebhookSignature: jest.fn().mockReturnValue(true),
    };
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'SITE_URL') return 'http://localhost:5173';
        if (key === 'PEDXO_HOLD_MINUTES') return 15;
        return undefined;
      }),
    } as unknown as ConfigService;

    service = new BookingsService(
      partyBookingModel as never,
      propertyBookingModel as never,
      partyModel as never,
      propertyModel as never,
      userModel as never,
      mailService as unknown as MailService,
      configService,
      pedxoService as unknown as PedxoService,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it('creates awaiting_payment party booking with held spots and checkout_url without sending QR email yet', async () => {
    const party = makeParty({ guest_capacity: 4 });
    partyModel.docs.push(party);
    pedxoService.createCheckoutSession.mockImplementation((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_party_1',
          merchant_order_id: payload.merchant_order_id,
          usd_amount_minor: payload.usd_amount_minor,
          checkout_url: 'http://localhost:5174/checkout?session=sess_party_1',
        }),
      ),
    );

    const res = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 3,
    })) as BookingResult;

    expect(res.status).toBe(BookingStatus.AWAITING_PAYMENT);
    expect(res.checkout_session_id).toBe('sess_party_1');
    expect(res.checkout_url).toBe(
      'http://localhost:5174/checkout?session=sess_party_1',
    );
    expect(res.hold_expires_at).toBeInstanceOf(Date);
    expect(res.tickets).toHaveLength(3);
    expect(res.tickets[0].code).toBeUndefined();
    expect(mailService.sendAll).not.toHaveBeenCalled();

    const bookingIdStr = res._id.toString();
    expect(pedxoService.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        merchant_order_id: `party_${bookingIdStr}_1`,
        usd_amount_minor: 7500,
        success_url: `http://localhost:5173/pay/return?bookingId=${bookingIdStr}&kind=party&result=success`,
        cancel_url: `http://localhost:5173/pay/return?bookingId=${bookingIdStr}&kind=party&result=cancelled`,
      }),
    );

    await expect(
      service.bookParty(otherGuestId.toHexString(), {
        partyId: party._id.toHexString(),
        guests: 2,
      }),
    ).rejects.toThrow(ConflictException);

    await expect(
      service.bookParty(guestId.toHexString(), {
        partyId: party._id.toHexString(),
        guests: 1,
      }),
    ).rejects.toThrow(/unpaid checkout/i);
  });

  it('keeps free party bookings unchanged (confirmed immediately with QR email and no checkout_url)', async () => {
    const party = makeParty({ price: 0, is_ticket_sales: 'false' });
    partyModel.docs.push(party);

    const res = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 2,
      without_ticket: true,
    })) as BookingResult;

    expect(res.status).toBe(BookingStatus.CONFIRMED);
    expect(res.checkout_url).toBeUndefined();
    expect(res.tickets[0].code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(pedxoService.createCheckoutSession).not.toHaveBeenCalled();

    await waitForCalls(mailService.sendAll, 1);
    expect(mailService.sendAll).toHaveBeenCalledTimes(1);
  });

  it('releases spots immediately (no spot leak) if createCheckoutSession fails', async () => {
    const party = makeParty({ guest_capacity: 3 });
    partyModel.docs.push(party);
    pedxoService.createCheckoutSession.mockRejectedValueOnce(
      new BadGatewayException('Pedxo error'),
    );

    await expect(
      service.bookParty(guestId.toHexString(), {
        partyId: party._id.toHexString(),
        guests: 3,
      }),
    ).rejects.toThrow(BadGatewayException);

    expect(partyBookingModel.docs[0].status).toBe(BookingStatus.PAYMENT_FAILED);
    expect(partyBookingModel.docs[0].hold_expires_at).toBeUndefined();

    pedxoService.createCheckoutSession.mockResolvedValueOnce(
      makeSession({ id: 'sess_party_2' }),
    );
    const retryNew = (await service.bookParty(otherGuestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 3,
    })) as BookingResult;
    expect(retryNew.status).toBe(BookingStatus.AWAITING_PAYMENT);
  });

  it('blocks overlapping hours for HOUR properties while allowing non-overlapping hours on the same day, and releases holds on cancel', async () => {
    const property = makeProperty({ charge_type: PropertyChargeType.HOUR });
    propertyModel.docs.push(property);
    const tomorrow = new Date(Date.now() + 86_400_000)
      .toISOString()
      .slice(0, 10);

    pedxoService.createCheckoutSession.mockImplementation((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_home_1',
          merchant_order_id: payload.merchant_order_id,
        }),
      ),
    );

    const created = (await service.bookProperty(guestId.toHexString(), {
      propertyId: property._id.toHexString(),
      date: tomorrow,
      start_time: '14:00',
      hours: 2,
      guests: 2,
    })) as BookingResult;
    expect(created.status).toBe(BookingStatus.AWAITING_PAYMENT);

    const taken = await service.takenTimes(property._id.toHexString());
    expect(taken).toHaveLength(1);

    // Exact same hours (14:00-16:00) and overlapping hours (15:00-17:00) must clash
    await expect(
      service.bookProperty(otherGuestId.toHexString(), {
        propertyId: property._id.toHexString(),
        date: tomorrow,
        start_time: '14:00',
        hours: 2,
        guests: 1,
      }),
    ).rejects.toThrow(ConflictException);

    await expect(
      service.bookProperty(otherGuestId.toHexString(), {
        propertyId: property._id.toHexString(),
        date: tomorrow,
        start_time: '15:00',
        hours: 2,
        guests: 1,
      }),
    ).rejects.toThrow(ConflictException);

    // Non-overlapping hours on the same day (16:00-18:00) must succeed
    pedxoService.createCheckoutSession.mockResolvedValueOnce(
      makeSession({ id: 'sess_home_non_overlap' }),
    );
    const nonOverlapping = (await service.bookProperty(
      otherGuestId.toHexString(),
      {
        propertyId: property._id.toHexString(),
        date: tomorrow,
        start_time: '16:00',
        hours: 2,
        guests: 1,
      },
    )) as BookingResult;
    expect(nonOverlapping.status).toBe(BookingStatus.AWAITING_PAYMENT);

    await service.handlePedxoWebhook({
      id: 'evt_cancel',
      type: 'checkout.cancelled',
      data: makeSession({
        id: 'sess_home_1',
        merchant_order_id: `property_${created._id.toString()}_1`,
        status: 'cancelled',
      }),
    });

    expect(propertyBookingModel.docs[0].status).toBe(BookingStatus.CANCELLED);
    expect(await service.takenTimes(property._id.toHexString())).toHaveLength(
      1,
    );

    pedxoService.createCheckoutSession.mockResolvedValueOnce(
      makeSession({ id: 'sess_home_2' }),
    );
    const second = (await service.bookProperty(otherGuestId.toHexString(), {
      propertyId: property._id.toHexString(),
      date: tomorrow,
      start_time: '14:00',
      hours: 2,
      guests: 2,
    })) as BookingResult;
    expect(second.status).toBe(BookingStatus.AWAITING_PAYMENT);
  });

  it('still blocks the whole day for DAY and PERSON properties', async () => {
    const dayProperty = makeProperty({ charge_type: PropertyChargeType.DAY });
    const personProperty = makeProperty({
      charge_type: PropertyChargeType.PERSON,
    });
    propertyModel.docs.push(dayProperty, personProperty);
    const tomorrow = new Date(Date.now() + 86_400_000)
      .toISOString()
      .slice(0, 10);

    pedxoService.createCheckoutSession.mockImplementation((payload) =>
      Promise.resolve(
        makeSession({
          id: `sess_${payload.merchant_order_id}`,
          merchant_order_id: payload.merchant_order_id,
        }),
      ),
    );

    await service.bookProperty(guestId.toHexString(), {
      propertyId: dayProperty._id.toHexString(),
      date: tomorrow,
      days: 1,
      guests: 2,
    });
    await expect(
      service.bookProperty(otherGuestId.toHexString(), {
        propertyId: dayProperty._id.toHexString(),
        date: tomorrow,
        days: 1,
        guests: 1,
      }),
    ).rejects.toThrow(ConflictException);

    await service.bookProperty(guestId.toHexString(), {
      propertyId: personProperty._id.toHexString(),
      date: tomorrow,
      start_time: '10:00',
      hours: 2,
      guests: 2,
    });
    await expect(
      service.bookProperty(otherGuestId.toHexString(), {
        propertyId: personProperty._id.toHexString(),
        date: tomorrow,
        start_time: '16:00',
        hours: 2,
        guests: 1,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('idempotently confirms paid booking via concurrent webhook + polling and sends QR emails once', async () => {
    const party = makeParty({ guest_capacity: 5 });
    partyModel.docs.push(party);
    pedxoService.createCheckoutSession.mockImplementation((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_paid_1',
          merchant_order_id: payload.merchant_order_id,
        }),
      ),
    );

    const created = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 2,
    })) as BookingResult;
    const bookingIdStr = created._id.toString();

    const paidSession = makeSession({
      id: 'sess_paid_1',
      merchant_order_id: `party_${bookingIdStr}_1`,
      status: 'paid',
      paid_currency: 'USD',
      paid_amount_minor: 5000,
      payment_reference: 'PEDXO-REF-1',
      paid_at: new Date().toISOString(),
    });
    pedxoService.getCheckoutSession.mockResolvedValue(paidSession);

    await Promise.all([
      service.handlePedxoWebhook({
        id: 'evt_paid_1',
        type: 'checkout.paid',
        data: paidSession,
      }),
      service.getPaymentStatus(guestId.toHexString(), 'party', bookingIdStr),
    ]);

    await service.handlePedxoWebhook({
      id: 'evt_paid_2',
      type: 'checkout.paid',
      data: paidSession,
    });

    await waitForCalls(mailService.sendAll, 1);

    expect(partyBookingModel.docs[0].status).toBe(BookingStatus.CONFIRMED);
    expect(partyBookingModel.docs[0].payment_reference).toBe('PEDXO-REF-1');
    expect(mailService.sendAll).toHaveBeenCalledTimes(1);

    const statusRes = await service.getPaymentStatus(
      guestId.toHexString(),
      'party',
      bookingIdStr,
    );
    expect(statusRes.status).toBe(BookingStatus.CONFIRMED);
    expect(statusRes.booking.tickets[0].code).toMatch(
      /^[A-Z0-9]{4}-[A-Z0-9]{4}$/,
    );
  });

  it('reconciles expired holds in expireRequests(): confirms paid missed-webhook bookings and expires unpaid ones', async () => {
    const party = makeParty({ guest_capacity: 10 });
    partyModel.docs.push(party);
    const past = new Date(Date.now() - 60_000);

    const paidMissedId = new Types.ObjectId();
    const unpaidExpiredId = new Types.ObjectId();
    partyBookingModel.docs.push(
      {
        _id: paidMissedId,
        partyId: party._id,
        guestId,
        hostId,
        guests: 2,
        total: 50,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: past,
        checkout_session_id: 'sess_missed_paid',
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'AAAA-BBBB' }],
        title: party.title,
      },
      {
        _id: unpaidExpiredId,
        partyId: party._id,
        guestId: otherGuestId,
        hostId,
        guests: 2,
        total: 50,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: past,
        checkout_session_id: 'sess_unpaid_exp',
        tickets: [
          { name: 'Tunde', email: 'tunde@example.com', code: 'CCCC-DDDD' },
        ],
        title: party.title,
      },
    );

    pedxoService.getCheckoutSession.mockImplementation((id: string) => {
      if (id === 'sess_missed_paid') {
        return Promise.resolve(
          makeSession({
            id,
            status: 'paid',
            payment_reference: 'REF-MISSED',
          }),
        );
      }
      return Promise.resolve(makeSession({ id, status: 'pending' }));
    });

    await service.expireRequests();
    await waitForCalls(mailService.sendAll, 1);

    const missedDoc = partyBookingModel.docs.find((d) =>
      d._id.equals(paidMissedId),
    );
    const expiredDoc = partyBookingModel.docs.find((d) =>
      d._id.equals(unpaidExpiredId),
    );
    expect(missedDoc?.status).toBe(BookingStatus.CONFIRMED);
    expect(expiredDoc?.status).toBe(BookingStatus.EXPIRED);
    expect(pedxoService.cancelCheckoutSession).toHaveBeenCalledWith(
      'sess_unpaid_exp',
    );
    expect(mailService.sendAll).toHaveBeenCalledTimes(1);
  });

  it('supports retryCheckout with new attempt number and ignores stale webhooks from prior session', async () => {
    const party = makeParty({ guest_capacity: 5 });
    partyModel.docs.push(party);

    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_attempt_1',
          merchant_order_id: payload.merchant_order_id,
          checkout_url: 'http://localhost:5174/checkout?session=sess_attempt_1',
        }),
      ),
    );
    const created = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 2,
    })) as BookingResult;
    const bookingIdStr = created._id.toString();

    pedxoService.getCheckoutSession.mockResolvedValueOnce(
      makeSession({
        id: 'sess_attempt_1',
        merchant_order_id: `party_${bookingIdStr}_1`,
        status: 'pending',
      }),
    );
    const resumed = await service.retryCheckout(
      guestId.toHexString(),
      'party',
      bookingIdStr,
    );
    expect(resumed.checkout_session_id).toBe('sess_attempt_1');
    expect(pedxoService.createCheckoutSession).toHaveBeenCalledTimes(1);

    await service.handlePedxoWebhook({
      id: 'evt_exp_1',
      type: 'checkout.expired',
      data: makeSession({
        id: 'sess_attempt_1',
        merchant_order_id: `party_${bookingIdStr}_1`,
        status: 'expired',
      }),
    });
    expect(partyBookingModel.docs[0].status).toBe(BookingStatus.EXPIRED);

    pedxoService.createCheckoutSession.mockResolvedValueOnce(
      makeSession({
        id: 'sess_attempt_2',
        merchant_order_id: `party_${bookingIdStr}_2`,
        checkout_url: 'http://localhost:5174/checkout?session=sess_attempt_2',
      }),
    );
    const retried = await service.retryCheckout(
      guestId.toHexString(),
      'party',
      bookingIdStr,
    );
    expect(retried.checkout_session_id).toBe('sess_attempt_2');
    expect(pedxoService.createCheckoutSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        merchant_order_id: `party_${bookingIdStr}_2`,
      }),
    );

    await service.handlePedxoWebhook({
      id: 'evt_stale_1',
      type: 'checkout.expired',
      data: makeSession({
        id: 'sess_attempt_1',
        merchant_order_id: `party_${bookingIdStr}_1`,
        status: 'expired',
      }),
    });
    expect(partyBookingModel.docs[0].status).toBe(
      BookingStatus.AWAITING_PAYMENT,
    );
    expect(partyBookingModel.docs[0].checkout_session_id).toBe(
      'sess_attempt_2',
    );
  });

  it('enforces checkIn rejection and host/guest status-change guards for awaiting_payment', async () => {
    const party = makeParty();
    partyModel.docs.push(party);
    pedxoService.createCheckoutSession.mockResolvedValueOnce(
      makeSession({ id: 'sess_guard_1' }),
    );

    const created = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 1,
    })) as BookingResult;
    const bookingIdStr = created._id.toString();
    const code = partyBookingModel.docs[0].tickets?.[0]?.code ?? '';

    await expect(service.checkIn(hostId.toHexString(), code)).rejects.toThrow(
      BadRequestException,
    );

    await expect(
      service.updatePartyBookingStatus(
        hostId.toHexString(),
        bookingIdStr,
        BookingStatus.CONFIRMED,
      ),
    ).rejects.toThrow(BadRequestException);

    pedxoService.getCheckoutSession.mockResolvedValueOnce(
      makeSession({ id: 'sess_guard_1', status: 'pending' }),
    );
    const cancelled = await service.updatePartyBookingStatus(
      guestId.toHexString(),
      bookingIdStr,
      BookingStatus.CANCELLED,
    );
    expect(cancelled.status).toBe(BookingStatus.CANCELLED);
    expect(pedxoService.cancelCheckoutSession).toHaveBeenCalledWith(
      'sess_guard_1',
    );
    expect(mailService.sendAll).not.toHaveBeenCalled();
  });

  it('handles checkout.refunded webhook by cancelling confirmed booking and notifying', async () => {
    const party = makeParty();
    partyModel.docs.push(party);
    const bookingId = new Types.ObjectId();
    partyBookingModel.docs.push({
      _id: bookingId,
      partyId: party._id,
      guestId,
      hostId,
      guests: 2,
      total: 50,
      status: BookingStatus.CONFIRMED,
      checkout_session_id: 'sess_refund_1',
      tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'AAAA-BBBB' }],
      title: party.title,
    });

    await service.handlePedxoWebhook({
      id: 'evt_refund_1',
      type: 'checkout.refunded',
      data: makeSession({ id: 'sess_refund_1', status: 'refunded' }),
    });

    await waitForCalls(mailService.sendAll, 1);
    expect(partyBookingModel.docs[0].status).toBe(BookingStatus.CANCELLED);
    expect(partyBookingModel.docs[0].payment_status).toBe('refunded');
    expect(mailService.sendAll).toHaveBeenCalledTimes(1);
  });

  it('holds and releases named ticket option stock (soldByTicket) for awaiting_payment bookings', async () => {
    const party = makeParty({
      guest_capacity: 20,
      ticket_options: [{ name: 'VIP', price: 50, available: 3 }],
    });
    partyModel.docs.push(party);
    pedxoService.createCheckoutSession.mockImplementation((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_vip_1',
          merchant_order_id: payload.merchant_order_id,
        }),
      ),
    );

    const booked = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 2,
      ticket_name: 'VIP',
    })) as BookingResult;
    expect(booked.status).toBe(BookingStatus.AWAITING_PAYMENT);

    await expect(
      service.bookParty(otherGuestId.toHexString(), {
        partyId: party._id.toHexString(),
        guests: 2,
        ticket_name: 'VIP',
      }),
    ).rejects.toThrow(/Only 1 spot of VIP left/);

    await service.handlePedxoWebhook({
      id: 'evt_vip_exp',
      type: 'checkout.expired',
      data: makeSession({
        id: 'sess_vip_1',
        merchant_order_id: `party_${booked._id.toString()}_1`,
        status: 'expired',
      }),
    });

    pedxoService.createCheckoutSession.mockResolvedValueOnce(
      makeSession({ id: 'sess_vip_2' }),
    );
    const second = (await service.bookParty(otherGuestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 2,
      ticket_name: 'VIP',
    })) as BookingResult;
    expect(second.status).toBe(BookingStatus.AWAITING_PAYMENT);
  });

  it('ignores stale attempt-1 checkout.paid webhook during in-flight attempt-2 retryCheckout (WebhookRace)', async () => {
    const party = makeParty({ guest_capacity: 5 });
    partyModel.docs.push(party);

    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_race_1',
          merchant_order_id: payload.merchant_order_id,
          checkout_url: 'http://localhost:5174/checkout?session=sess_race_1',
        }),
      ),
    );
    const created = (await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 2,
    })) as BookingResult;
    const bookingIdStr = created._id.toString();

    await service.handlePedxoWebhook({
      id: 'evt_race_exp',
      type: 'checkout.expired',
      data: makeSession({
        id: 'sess_race_1',
        merchant_order_id: `party_${bookingIdStr}_1`,
        status: 'expired',
      }),
    });
    expect(partyBookingModel.docs[0].status).toBe(BookingStatus.EXPIRED);

    let resolveRetry!: (session: PedxoCheckoutSession) => void;
    let markAttempt2Started!: () => void;
    const attempt2Started = new Promise<void>((resolve) => {
      markAttempt2Started = resolve;
    });
    pedxoService.createCheckoutSession.mockImplementationOnce(
      () =>
        new Promise<PedxoCheckoutSession>((resolve) => {
          resolveRetry = resolve;
          markAttempt2Started();
        }),
    );

    const retryPromise = service.retryCheckout(
      guestId.toHexString(),
      'party',
      bookingIdStr,
    );
    await attempt2Started;

    expect(partyBookingModel.docs[0].checkout_attempt).toBe(2);
    expect(partyBookingModel.docs[0].merchant_order_id).toBe(
      `party_${bookingIdStr}_2`,
    );
    expect(partyBookingModel.docs[0].checkout_session_id).toBeUndefined();

    await service.handlePedxoWebhook({
      id: 'evt_stale_paid_1',
      type: 'checkout.paid',
      data: makeSession({
        id: 'sess_race_1',
        merchant_order_id: `party_${bookingIdStr}_1`,
        status: 'paid',
        payment_reference: 'STALE-REF-1',
        paid_at: new Date().toISOString(),
      }),
    });

    resolveRetry(
      makeSession({
        id: 'sess_race_2',
        merchant_order_id: `party_${bookingIdStr}_2`,
        checkout_url: 'http://localhost:5174/checkout?session=sess_race_2',
      }),
    );
    const retried = await retryPromise;

    expect(retried.checkout_session_id).toBe('sess_race_2');
    expect(partyBookingModel.docs[0].status).toBe(
      BookingStatus.AWAITING_PAYMENT,
    );
    expect(partyBookingModel.docs[0].checkout_session_id).toBe('sess_race_2');
    expect(partyBookingModel.docs[0].merchant_order_id).toBe(
      `party_${bookingIdStr}_2`,
    );
    expect(mailService.sendAll).not.toHaveBeenCalled();
  });

  it('rejects stale merchant_order_id in releaseUnpaidBooking and checkout.refunded webhooks', async () => {
    const party = makeParty({ guest_capacity: 5 });
    partyModel.docs.push(party);

    const awaitingUnsetId = new Types.ObjectId();
    const awaitingAttempt2Id = new Types.ObjectId();
    const confirmedId = new Types.ObjectId();
    partyBookingModel.docs.push(
      {
        _id: awaitingUnsetId,
        partyId: party._id,
        guestId,
        hostId,
        guests: 1,
        total: 25,
        status: BookingStatus.AWAITING_PAYMENT,
        checkout_attempt: 2,
        merchant_order_id: `party_${awaitingUnsetId.toString()}_2`,
        hold_expires_at: new Date(Date.now() + 10 * 60_000),
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'AAAA-1111' }],
        title: party.title,
      },
      {
        _id: awaitingAttempt2Id,
        partyId: party._id,
        guestId: otherGuestId,
        hostId,
        guests: 1,
        total: 25,
        status: BookingStatus.AWAITING_PAYMENT,
        checkout_attempt: 2,
        checkout_session_id: 'sess_attempt2_active',
        merchant_order_id: `party_${awaitingAttempt2Id.toString()}_2`,
        hold_expires_at: new Date(Date.now() + 10 * 60_000),
        tickets: [
          { name: 'Tunde', email: 'tunde@example.com', code: 'BBBB-2222' },
        ],
        title: party.title,
      },
      {
        _id: confirmedId,
        partyId: party._id,
        guestId,
        hostId,
        guests: 1,
        total: 25,
        status: BookingStatus.CONFIRMED,
        checkout_session_id: 'sess_conf_2',
        merchant_order_id: `party_${confirmedId.toString()}_2`,
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'CCCC-3333' }],
        title: party.title,
      },
    );

    await service.handlePedxoWebhook({
      id: 'evt_stale_cancel_unset',
      type: 'checkout.cancelled',
      data: makeSession({
        id: 'sess_attempt1_old',
        merchant_order_id: `party_${awaitingUnsetId.toString()}_1`,
        status: 'cancelled',
      }),
    });
    expect(partyBookingModel.docs[0].status).toBe(
      BookingStatus.AWAITING_PAYMENT,
    );

    await service.handlePedxoWebhook({
      id: 'evt_stale_exp_mismatch',
      type: 'checkout.expired',
      data: makeSession({
        id: 'sess_attempt2_active',
        merchant_order_id: `party_${awaitingAttempt2Id.toString()}_1`,
        status: 'expired',
      }),
    });
    expect(partyBookingModel.docs[1].status).toBe(
      BookingStatus.AWAITING_PAYMENT,
    );

    await service.handlePedxoWebhook({
      id: 'evt_stale_refund_mismatch',
      type: 'checkout.refunded',
      data: makeSession({
        id: 'sess_conf_2',
        merchant_order_id: `party_${confirmedId.toString()}_1`,
        status: 'refunded',
      }),
    });
    expect(partyBookingModel.docs[2].status).toBe(BookingStatus.CONFIRMED);
    expect(mailService.sendAll).not.toHaveBeenCalled();
  });

  it('prevents expired-hold AWAITING_PAYMENT overbooking on checkout.paid and recovers when capacity is free', async () => {
    const party = makeParty({ guest_capacity: 2 });
    partyModel.docs.push(party);
    const expiredFullId = new Types.ObjectId();

    partyBookingModel.docs.push(
      {
        _id: expiredFullId,
        partyId: party._id,
        guestId,
        hostId,
        guests: 2,
        total: 50,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: new Date(Date.now() - 60_000),
        checkout_session_id: 'sess_exp_race',
        merchant_order_id: `party_${expiredFullId.toString()}_1`,
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'AAAA-BBBB' }],
        title: party.title,
      },
      {
        _id: new Types.ObjectId(),
        partyId: party._id,
        guestId: otherGuestId,
        hostId,
        guests: 2,
        total: 50,
        status: BookingStatus.CONFIRMED,
        tickets: [
          { name: 'Tunde', email: 'tunde@example.com', code: 'CCCC-DDDD' },
        ],
        title: party.title,
      },
    );

    await service.handlePedxoWebhook({
      id: 'evt_exp_race_full',
      type: 'checkout.paid',
      data: makeSession({
        id: 'sess_exp_race',
        merchant_order_id: `party_${expiredFullId.toString()}_1`,
        status: 'paid',
        payment_reference: 'REF-LATE-FULL',
        paid_at: new Date().toISOString(),
      }),
    });

    const fullDoc = partyBookingModel.docs.find((d) =>
      d._id.equals(expiredFullId),
    );
    expect(fullDoc?.status).toBe(BookingStatus.EXPIRED);
    expect(fullDoc?.hold_expires_at).toBeUndefined();
    expect(fullDoc?.payment_status).toBe('paid');
    expect(fullDoc?.last_payment_error).toBe(
      'Payment settled after hold expired and listing capacity was filled',
    );
    expect(mailService.sendAll).not.toHaveBeenCalled();

    const freeParty = makeParty({ guest_capacity: 4 });
    partyModel.docs.push(freeParty);
    const expiredFreeId = new Types.ObjectId();
    partyBookingModel.docs.push({
      _id: expiredFreeId,
      partyId: freeParty._id,
      guestId,
      hostId,
      guests: 2,
      total: 50,
      status: BookingStatus.AWAITING_PAYMENT,
      hold_expires_at: new Date(Date.now() - 60_000),
      checkout_session_id: 'sess_exp_free',
      merchant_order_id: `party_${expiredFreeId.toString()}_1`,
      tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'EEEE-FFFF' }],
      title: freeParty.title,
    });

    await service.handlePedxoWebhook({
      id: 'evt_exp_free',
      type: 'checkout.paid',
      data: makeSession({
        id: 'sess_exp_free',
        merchant_order_id: `party_${expiredFreeId.toString()}_1`,
        status: 'paid',
        payment_reference: 'REF-LATE-FREE',
        paid_at: new Date().toISOString(),
      }),
    });
    await waitForCalls(mailService.sendAll, 1);

    const freeDoc = partyBookingModel.docs.find((d) =>
      d._id.equals(expiredFreeId),
    );
    expect(freeDoc?.status).toBe(BookingStatus.CONFIRMED);
    expect(freeDoc?.hold_expires_at).toBeUndefined();
    expect(mailService.sendAll).toHaveBeenCalledTimes(1);
  });

  it('rejects retryCheckout for past HOUR and yesterday DAY properties while allowing same-day DAY retries', async () => {
    const hourProperty = makeProperty({ charge_type: PropertyChargeType.HOUR });
    const dayProperty = makeProperty({ charge_type: PropertyChargeType.DAY });
    propertyModel.docs.push(hourProperty, dayProperty);

    const now = new Date();
    const pastHourId = new Types.ObjectId();
    const yesterdayNg = new Date(Date.now() - 86_400_000 + 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const yesterdayStart = nigeriaDateTime(yesterdayNg, '00:00');
    const pastDayId = new Types.ObjectId();
    const todayNg = new Date(Date.now() + 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const todayStart = nigeriaDateTime(todayNg, '00:00');
    const sameDayId = new Types.ObjectId();

    propertyBookingModel.docs.push(
      {
        _id: pastHourId,
        propertyId: hourProperty._id,
        guestId,
        hostId,
        guests: 2,
        start_at: new Date(now.getTime() - 2 * 3_600_000),
        end_at: new Date(now.getTime() - 3_600_000),
        hours: 1,
        total: 40,
        status: BookingStatus.PAYMENT_FAILED,
        charge_type: PropertyChargeType.HOUR,
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'HOUR-1111' }],
        title: hourProperty.title,
      },
      {
        _id: pastDayId,
        propertyId: dayProperty._id,
        guestId,
        hostId,
        guests: 2,
        start_at: yesterdayStart,
        end_at: new Date(yesterdayStart.getTime() + 86_400_000),
        hours: 24,
        days: 1,
        total: 40,
        status: BookingStatus.EXPIRED,
        charge_type: PropertyChargeType.DAY,
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'YEST-2222' }],
        title: dayProperty.title,
      },
      {
        _id: sameDayId,
        propertyId: dayProperty._id,
        guestId,
        hostId,
        guests: 2,
        start_at: todayStart,
        end_at: new Date(todayStart.getTime() + 86_400_000),
        hours: 24,
        days: 1,
        total: 40,
        status: BookingStatus.EXPIRED,
        checkout_attempt: 1,
        charge_type: PropertyChargeType.DAY,
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'TODY-3333' }],
        title: dayProperty.title,
      },
    );

    await expect(
      service.retryCheckout(
        guestId.toHexString(),
        'property',
        pastHourId.toHexString(),
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.retryCheckout(
        guestId.toHexString(),
        'property',
        pastDayId.toHexString(),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(pedxoService.createCheckoutSession).not.toHaveBeenCalled();

    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_sameday_retry',
          merchant_order_id: payload.merchant_order_id,
          checkout_url:
            'http://localhost:5174/checkout?session=sess_sameday_retry',
        }),
      ),
    );
    const retried = await service.retryCheckout(
      guestId.toHexString(),
      'property',
      sameDayId.toHexString(),
    );
    expect(retried.checkout_session_id).toBe('sess_sameday_retry');
    expect(pedxoService.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('allows cancelling same-day DAY awaiting_payment booking while blocking confirmed/pending same-day DAY cancellation', async () => {
    const dayProperty = makeProperty({ charge_type: PropertyChargeType.DAY });
    propertyModel.docs.push(dayProperty);
    const todayNg = new Date(Date.now() + 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_day_cancel',
          merchant_order_id: payload.merchant_order_id,
        }),
      ),
    );
    const created = (await service.bookProperty(guestId.toHexString(), {
      propertyId: dayProperty._id.toHexString(),
      date: todayNg,
      days: 1,
      guests: 2,
    })) as BookingResult;

    pedxoService.getCheckoutSession.mockResolvedValueOnce(
      makeSession({
        id: 'sess_day_cancel',
        merchant_order_id: `property_${created._id.toString()}_1`,
        status: 'pending',
      }),
    );
    const cancelled = await service.updatePropertyBookingStatus(
      guestId.toHexString(),
      created._id.toString(),
      BookingStatus.CANCELLED,
    );
    expect(cancelled.status).toBe(BookingStatus.CANCELLED);
    expect(cancelled.payment_status).toBe('cancelled');
    expect(cancelled.hold_expires_at).toBeUndefined();
    expect(pedxoService.cancelCheckoutSession).toHaveBeenCalledWith(
      'sess_day_cancel',
    );
    expect(
      await service.takenTimes(dayProperty._id.toHexString()),
    ).toHaveLength(0);

    const todayStart = nigeriaDateTime(todayNg, '00:00');
    const confirmedId = new Types.ObjectId();
    const pendingId = new Types.ObjectId();
    propertyBookingModel.docs.push(
      {
        _id: confirmedId,
        propertyId: dayProperty._id,
        guestId,
        hostId,
        guests: 2,
        start_at: todayStart,
        end_at: new Date(todayStart.getTime() + 86_400_000),
        hours: 24,
        days: 1,
        total: 40,
        status: BookingStatus.CONFIRMED,
        charge_type: PropertyChargeType.DAY,
        tickets: [{ name: 'Ada', email: 'ada@example.com', code: 'CONF-1111' }],
        title: dayProperty.title,
      },
      {
        _id: pendingId,
        propertyId: dayProperty._id,
        guestId: otherGuestId,
        hostId,
        guests: 2,
        start_at: todayStart,
        end_at: new Date(todayStart.getTime() + 86_400_000),
        hours: 24,
        days: 1,
        total: 40,
        status: BookingStatus.PENDING,
        charge_type: PropertyChargeType.DAY,
        tickets: [
          { name: 'Tunde', email: 'tunde@example.com', code: 'PEND-2222' },
        ],
        title: dayProperty.title,
      },
    );

    await expect(
      service.updatePropertyBookingStatus(
        guestId.toHexString(),
        confirmedId.toHexString(),
        BookingStatus.CANCELLED,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.updatePropertyBookingStatus(
        otherGuestId.toHexString(),
        pendingId.toHexString(),
        BookingStatus.CANCELLED,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects guests > 10000 at service level for both bookParty and bookProperty without persisting or calling Pedxo', async () => {
    const party = makeParty({ guest_capacity: 20_000 });
    const property = makeProperty({ guest_capacity: 20_000 });
    partyModel.docs.push(party);
    propertyModel.docs.push(property);
    const tomorrow = new Date(Date.now() + 86_400_000)
      .toISOString()
      .slice(0, 10);

    await expect(
      service.bookParty(guestId.toHexString(), {
        partyId: party._id.toHexString(),
        guests: 10_001,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.bookProperty(guestId.toHexString(), {
        propertyId: property._id.toHexString(),
        date: tomorrow,
        start_time: '14:00',
        hours: 2,
        guests: 10_001,
      }),
    ).rejects.toThrow(BadRequestException);

    expect(partyBookingModel.docs).toHaveLength(0);
    expect(propertyBookingModel.docs).toHaveLength(0);
    expect(pedxoService.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('passes 85/15 split and host payout hold schedule to Pedxo when host has linked a Pedxo wallet', async () => {
    const hostDoc = userModel.docs.find((u) => u._id === hostId);
    if (hostDoc) {
      hostDoc.pedxoWalletEmail = 'host.wallet@pedxo.com';
      hostDoc.payoutSchedule = 'monthly';
    }
    const party = makeParty({ price: 100 });
    partyModel.docs.push(party);
    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_split_monthly',
          merchant_order_id: payload.merchant_order_id,
          checkout_url: 'http://localhost:5174/checkout?session=sess_split_monthly',
        }),
      ),
    );

    await service.bookParty(guestId.toHexString(), {
      partyId: party._id.toHexString(),
      guests: 1,
    });

    expect(pedxoService.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        split: {
          recipient_email: 'host.wallet@pedxo.com',
          platform_fee_bps: 1500,
          settlement_hold_days: 30,
        },
      }),
    );

    if (hostDoc) {
      hostDoc.payoutSchedule = 'weekly';
    }
    const party2 = makeParty({ price: 100 });
    partyModel.docs.push(party2);
    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_split_weekly',
          merchant_order_id: payload.merchant_order_id,
          checkout_url: 'http://localhost:5174/checkout?session=sess_split_weekly',
        }),
      ),
    );

    await service.bookParty(guestId.toHexString(), {
      partyId: party2._id.toHexString(),
      guests: 1,
    });

    expect(pedxoService.createCheckoutSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        split: {
          recipient_email: 'host.wallet@pedxo.com',
          platform_fee_bps: 1500,
          settlement_hold_days: 7,
        },
      }),
    );
  });

  it('keeps buyer description clean and puts unlinked host info in private merchant_note', async () => {
    const hostDoc = userModel.docs.find((u) => u._id.equals(hostId));
    if (hostDoc) {
      delete hostDoc.pedxoWalletEmail;
    }
    const partyUnlinked = makeParty({ price: 80, title: 'Sunset Boat Party' });
    partyModel.docs.push(partyUnlinked);

    pedxoService.createCheckoutSession.mockImplementationOnce((payload) =>
      Promise.resolve(
        makeSession({
          id: 'sess_unlinked_host',
          merchant_order_id: payload.merchant_order_id,
          checkout_url: 'http://localhost:5174/checkout?session=sess_unlinked_host',
        }),
      ),
    );

    await service.bookParty(guestId.toHexString(), {
      partyId: partyUnlinked._id.toHexString(),
      guests: 2,
    });

    const lastPayload = pedxoService.createCheckoutSession.mock.calls.at(-1)?.[0];
    expect(lastPayload?.split).toBeUndefined();
    expect(lastPayload?.description).not.toContain('Unlinked Host');
    expect(lastPayload?.description).not.toContain(hostDoc?.email || '__none__');
    expect(lastPayload?.merchant_note).toBe(
      `Host: ${hostDoc?.firstName || ''} ${hostDoc?.lastName || ''}`.trim(),
    );
    expect(lastPayload?.merchant_note).not.toContain('Settle 85%');
  });
});

async function waitForCalls(
  mockFn: jest.Mock,
  count: number,
  timeoutMs = 10000,
) {
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; i < 200; i += 1) {
    if (mockFn.mock.calls.length >= count) return;
    if (i >= 5 && Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
