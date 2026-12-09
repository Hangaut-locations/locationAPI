import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { BookingStatus } from '../bookings/schemas/booking-status';
import { MediaService } from '../media/media.service';
import { PartiesService } from './parties.service';

describe('PartiesService (choicesLeft spot holding)', () => {
  it('counts confirmed and unexpired awaiting_payment bookings while ignoring expired/cancelled/failed/pending', async () => {
    const partyId = new Types.ObjectId();
    const ownerId = new Types.ObjectId();
    const future = new Date(Date.now() + 10 * 60_000);
    const past = new Date(Date.now() - 60_000);

    const bookings = [
      {
        partyId,
        status: BookingStatus.CONFIRMED,
        guests: 2,
        ticket_name: 'VIP',
      },
      {
        partyId,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: future,
        guests: 3,
        ticket_names: ['VIP'],
      },
      {
        partyId,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: past,
        guests: 4,
        ticket_name: 'VIP',
      },
      {
        partyId,
        status: BookingStatus.CANCELLED,
        guests: 2,
        ticket_name: 'VIP',
      },
      {
        partyId,
        status: BookingStatus.EXPIRED,
        guests: 2,
        ticket_name: 'VIP',
      },
      {
        partyId,
        status: BookingStatus.PAYMENT_FAILED,
        guests: 2,
        ticket_name: 'VIP',
      },
      {
        partyId,
        status: BookingStatus.PENDING,
        guests: 2,
        ticket_name: 'VIP',
      },
    ];

    const ticketOptions = [{ name: 'VIP', price: 50, available: 10 }];
    const partyDoc = {
      _id: partyId,
      ownerId,
      status: 'published',
      visibility: 'public',
      ticket_options: ticketOptions,
      toObject() {
        return {
          _id: partyId,
          ownerId,
          status: 'published',
          visibility: 'public',
          ticket_options: ticketOptions,
        };
      },
    };

    const partyModel = {
      findById: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue(partyDoc),
        }),
      }),
    };

    const userModel = {
      findById: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockReturnValue({
            exec: jest.fn().mockResolvedValue(null),
          }),
        }),
      }),
    };

    let capturedMatch: Record<string, unknown> | undefined;
    const partyBookingModel = {
      aggregate: jest.fn(
        (pipeline: Array<{ $match?: Record<string, unknown> }>) => {
          capturedMatch = pipeline[0]?.$match;
          const andBranches =
            (capturedMatch?.$and as Array<Record<string, unknown>>) ?? [];
          const heldCond = andBranches.find(
            (b) => '$or' in b && Array.isArray(b.$or),
          );
          const orBranches =
            (heldCond?.$or as Array<Record<string, unknown>>) ?? [];
          const heldBranch = orBranches.find((b) => 'hold_expires_at' in b);
          const now =
            (heldBranch?.hold_expires_at as { $gt?: Date })?.$gt ?? new Date();

          const counts = new Map<string, number>();
          for (const b of bookings) {
            if (String(b.partyId) !== String(partyId)) continue;
            const isHeld =
              b.status === BookingStatus.CONFIRMED ||
              (b.status === BookingStatus.AWAITING_PAYMENT &&
                b.hold_expires_at !== undefined &&
                b.hold_expires_at > now);
            if (!isHeld) continue;
            const names = b.ticket_names?.length
              ? b.ticket_names
              : b.ticket_name
                ? [b.ticket_name]
                : [];
            for (const n of names) {
              const key = n.toLowerCase();
              counts.set(key, (counts.get(key) ?? 0) + b.guests);
            }
          }
          return Promise.resolve(
            Array.from(counts.entries()).map(([id, guests]) => ({
              _id: id,
              guests,
            })),
          );
        },
      ),
    };

    const configService = {
      getOrThrow: jest.fn((key: string) => {
        if (key === 'CLOUDINARY_URL') return 'cloudinary://key:sec@cloud';
        return 'test-val';
      }),
    } as unknown as ConfigService;

    const service = new PartiesService(
      partyModel as never,
      {} as never,
      userModel as never,
      partyBookingModel as never,
      configService,
      {} as MediaService,
    );

    const result = await service.findById(partyId.toHexString());
    expect(capturedMatch).toBeDefined();
    const andBranches =
      (capturedMatch?.$and as Array<Record<string, unknown>>) ?? [];
    const heldCond = andBranches.find(
      (b) => '$or' in b && Array.isArray(b.$or),
    );
    const orBranches = (heldCond?.$or as Array<Record<string, unknown>>) ?? [];
    expect(orBranches[0]).toEqual({ status: BookingStatus.CONFIRMED });
    expect(orBranches[1]?.status).toBe(BookingStatus.AWAITING_PAYMENT);
    expect(
      (orBranches[1]?.hold_expires_at as { $gt?: unknown })?.$gt,
    ).toBeInstanceOf(Date);
    const options = result?.ticket_options as Array<{
      name: string;
      left: number;
    }>;
    expect(options).toEqual([
      {
        name: 'VIP',
        price: 50,
        available: 10,
        details: undefined,
        left: 5,
      },
    ]);
  });
});
