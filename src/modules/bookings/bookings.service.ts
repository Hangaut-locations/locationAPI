import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomInt } from 'crypto';
import { isValidObjectId, Model, Types } from 'mongoose';
import { canOpenListing, Visibility } from '../listings/visibility';
import { Mail, MailService } from '../mail/mail.service';
import { partyExpiry } from '../parties/parties.service';
import {
  ChargeType,
  Party,
  StatusType as PartyStatus,
} from '../parties/schemas/party.schema';
import {
  PedxoCheckoutSession,
  PedxoService,
  PedxoWebhookEvent,
} from '../pedxo/pedxo.service';
import {
  ChargeType as PropertyChargeType,
  Property,
  StatusType as PropertyStatus,
} from '../property/schemas/property.schema';
import { User } from '../users/schemas/user.schema';
import {
  AnyBooking,
  cancelledMails,
  confirmedMails,
  DeclineReason,
  declinedMails,
  fullName,
  Kind,
  Person,
  requestMails,
} from './booking-mails';
import { CreatePartyBookingDto } from './dto/create-party-booking.dto';
import { CreatePropertyBookingDto } from './dto/create-property-booking.dto';
import { FriendDto } from './dto/friend.dto';
import {
  ACTIVE_STATUSES,
  BookingStatus,
  heldBookingMatch,
} from './schemas/booking-status';
import { PartyBooking } from './schemas/party-booking.schema';
import { PropertyBooking } from './schemas/property-booking.schema';
import { Ticket } from './schemas/ticket.schema';

/** Nigeria (WAT) is UTC+1 all year. */
const NIGERIA_UTC_OFFSET_MS = 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EXPIRE_EVERY_MS = 5 * 60 * 1000;
const GUEST_FIELDS = 'firstName lastName email phone';
const MAX_USD_AMOUNT_MINOR = 0xffffffff;
const MAX_BOOKING_GUESTS = 10_000;

// No 0/O or 1/I/L, so codes read out at the door don't get mixed up.
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Like "K7M2-QX9P". */
const newCode = () => {
  const chars = Array.from(
    { length: 8 },
    () => CODE_LETTERS[randomInt(CODE_LETTERS.length)],
  ).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
};

/** Hosts can type "k7m2 qx9p" or "K7M2QX9P". */
const cleanCode = (code: string) => {
  const chars = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return chars.length === 8 ? `${chars.slice(0, 4)}-${chars.slice(4)}` : chars;
};

const bookerName = (guest: Person | null) =>
  guest ? fullName(guest) : 'Deleted account';

const clockAt = (date: Date) =>
  date.toLocaleTimeString('en-GB', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Africa/Lagos',
  });

/** "2026-10-20" + "14:00" in Nigeria time. */
export const nigeriaDateTime = (date: string, time: string): Date => {
  const day = new Date(date);
  const [hours, minutes] = time.split(':').map(Number);
  return new Date(
    Date.UTC(
      day.getUTCFullYear(),
      day.getUTCMonth(),
      day.getUTCDate(),
      hours,
      minutes,
    ) - NIGERIA_UTC_OFFSET_MS,
  );
};

/** Nigeria calendar day of a moment, like "2026-10-20". */
const nigeriaDate = (moment: Date) =>
  new Date(moment.getTime() + NIGERIA_UTC_OFFSET_MS).toISOString().slice(0, 10);

/** First blocked day a booking touches, a late booking can run past midnight. */
const blockedDayIn = (blocked: string[], startAt: Date, endAt: Date) => {
  if (!blocked.length) return undefined;
  const lastDay = nigeriaDate(new Date(endAt.getTime() - 1));
  for (let day = startAt; ; day = new Date(day.getTime() + DAY_MS)) {
    const date = nigeriaDate(day);
    if (blocked.includes(date)) return date;
    if (date >= lastDay) return undefined;
  }
};

/** Homes take one booking a day, except hourly listings which hold exact hour windows. */
const wholeDays = (startAt: Date, endAt: Date) => {
  const lastDay = nigeriaDate(new Date(endAt.getTime() - 1));
  return {
    from: nigeriaDateTime(nigeriaDate(startAt), '00:00'),
    to: new Date(nigeriaDateTime(lastDay, '00:00').getTime() + DAY_MS),
  };
};

const bookingWindow = (
  chargeType: string | undefined,
  startAt: Date,
  endAt: Date,
) =>
  chargeType === PropertyChargeType.HOUR
    ? { from: startAt, to: endAt }
    : wholeDays(startAt, endAt);

const readableDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

/** Start and end date both count, so a one-day party is 1. */
export const partyLengthInDays = (
  startDate?: Date | string,
  endDate?: Date | string,
): number => {
  if (!startDate || !endDate) return 1;
  const days =
    Math.round(
      (new Date(endDate).getTime() - new Date(startDate).getTime()) / DAY_MS,
    ) + 1;
  return Math.max(days, 1);
};

/** The host answers before the party starts, or before it ends if it already started. */
const partyRespondBy = (party: Party) => {
  if (!party.start_date) return undefined;
  const startsAt = nigeriaDateTime(
    new Date(party.start_date).toISOString(),
    party.start_time ?? '00:00',
  );
  if (startsAt > new Date() || !party.end_date) return startsAt;
  return partyExpiry(party.end_date);
};

const fieldError = (field: string, message: string) =>
  new BadRequestException({
    message: 'Validation failed',
    data: [{ field, messages: [message] }],
  });

const spotsText = (count: number) => `${count} spot${count === 1 ? '' : 's'}`;

const assertFriends = (guests: number, friends: FriendDto[]) => {
  if (friends.length > guests - 1) {
    throw fieldError(
      'friends',
      guests === 1
        ? "You're only booking for yourself, so there's no friend to add"
        : `You're booking for ${guests}, so add up to ${guests - 1} friends`,
    );
  }
};

/** Booker first, then friends. Spots without a friend send the code to the booker. */
const makeTickets = (
  guest: Person,
  guests: number,
  friends: FriendDto[],
): Ticket[] => {
  const booker = fullName(guest);
  return [
    { name: booker, email: guest.email, code: newCode() },
    ...Array.from({ length: guests - 1 }, (_, index) => ({
      name: friends[index]?.name ?? `${booker} +${index + 1}`,
      email: friends[index]?.email ?? guest.email,
      code: newCode(),
    })),
  ];
};

/** Codes only show once the host accepts. */
const withCodesIfConfirmed = <
  T extends { status: BookingStatus; tickets?: Ticket[] },
>(
  booking: T,
) =>
  booking.status === BookingStatus.CONFIRMED
    ? booking
    : {
        ...booking,
        tickets: (booking.tickets ?? []).map((ticket) => ({
          name: ticket.name,
          email: ticket.email,
          checked_in_at: ticket.checked_in_at,
        })),
      };

type Booking = PartyBooking | PropertyBooking;
export type BookingKind = 'party' | 'property';

@Injectable()
export class BookingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingsService.name);
  private expireTimer?: NodeJS.Timeout;
  private expiring?: Promise<void>;

  constructor(
    @InjectModel(PartyBooking.name)
    private partyBookingModel: Model<PartyBooking>,
    @InjectModel(PropertyBooking.name)
    private propertyBookingModel: Model<PropertyBooking>,
    @InjectModel(Party.name) private partyModel: Model<Party>,
    @InjectModel(Property.name) private propertyModel: Model<Property>,
    @InjectModel(User.name) private userModel: Model<User>,
    private mailService: MailService,
    private configService: ConfigService,
    private pedxoService: PedxoService,
  ) {}

  onModuleInit() {
    this.expireTimer = setInterval(() => {
      this.expireRequests().catch((error) =>
        this.logger.error('Closing old requests failed', error),
      );
    }, EXPIRE_EVERY_MS);
    this.expireTimer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.expireTimer);
  }

  private get siteUrl() {
    return this.configService.get<string>('SITE_URL') ?? '';
  }

  private get checkoutBaseSiteUrl() {
    return (this.siteUrl || 'https://hangaut.pedxo.com').replace(/\/+$/, '');
  }

  private get holdMinutes(): number {
    const raw = this.configService.get<number>('PEDXO_HOLD_MINUTES');
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
      ? raw
      : 15;
  }

  private normalizeKind(rawKind: string): BookingKind {
    if (rawKind === 'party' || rawKind === 'parties') return 'party';
    if (rawKind === 'property' || rawKind === 'properties') return 'property';
    throw new BadRequestException('Invalid booking kind');
  }

  private toPlainBooking<T extends Booking>(booking: T): T {
    if (typeof (booking as { toObject?: () => T }).toObject === 'function') {
      return (booking as { toObject: () => T }).toObject();
    }
    return booking;
  }

  private computeUsdAmountMinor(total: number): number {
    const usdAmountMinor = Math.round(total * 100);
    if (
      !Number.isSafeInteger(usdAmountMinor) ||
      usdAmountMinor < 1 ||
      usdAmountMinor > MAX_USD_AMOUNT_MINOR
    ) {
      throw new BadRequestException('Booking total is invalid for checkout');
    }
    return usdAmountMinor;
  }

  private isPropertyBookingPast(
    booking: PropertyBooking,
    chargeType: string | undefined,
    now: Date,
  ): boolean {
    if (chargeType === PropertyChargeType.DAY) {
      return (
        booking.end_at <= now ||
        nigeriaDate(booking.start_at) < nigeriaDate(now)
      );
    }
    return booking.start_at <= now;
  }

  private findPerson(id: Types.ObjectId | string) {
    return this.userModel
      .findById(id)
      .select('firstName lastName email phone pedxoWalletEmail payoutSchedule')
      .lean<
        Person & {
          pedxoWalletEmail?: string;
          payoutSchedule?: 'weekly' | 'monthly';
        }
      >()
      .exec();
  }

  /** Sends in the background, the booking already went through. */
  private notify(
    item: AnyBooking,
    build: (guest: Person, host: Person) => Mail[] | Promise<Mail[]>,
  ) {
    void Promise.all([
      this.findPerson(item.booking.guestId),
      this.findPerson(item.booking.hostId),
    ])
      .then(async ([guest, host]) =>
        guest && host
          ? this.mailService.sendAll(await build(guest, host))
          : undefined,
      )
      .catch((error) => this.logger.error('Booking emails failed', error));
  }

  /** Instant bookings send codes now, requests wait for the host. */
  private notifyBooked(item: AnyBooking, privateParty = false) {
    this.notify(item, (guest, host) =>
      item.booking.status === BookingStatus.CONFIRMED
        ? confirmedMails(item, guest, host, this.siteUrl, false)
        : requestMails(item, guest, host, this.siteUrl, privateParty),
    );
  }

  private notifyStatus(
    item: AnyBooking,
    userId: string,
    wasConfirmed: boolean,
  ) {
    const byHost = item.booking.hostId.toString() === userId.toString();
    this.notify(item, (guest, host) => {
      switch (item.booking.status) {
        case BookingStatus.CONFIRMED:
          return confirmedMails(item, guest, host, this.siteUrl, true);
        case BookingStatus.DECLINED:
          return declinedMails(item, guest, host, this.siteUrl, 'host');
        case BookingStatus.CANCELLED:
          return cancelledMails(
            item,
            guest,
            host,
            this.siteUrl,
            byHost,
            wasConfirmed,
          );
        default:
          return [];
      }
    });
  }

  async bookParty(guestId: string, bookingData: CreatePartyBookingDto) {
    const party = await this.partyModel
      .findById(bookingData.partyId)
      .select('+private_key')
      .exec();
    const hasEnded = !!party?.expires_at && party.expires_at <= new Date();
    if (!party || party.status === PartyStatus.DRAFT || hasEnded) {
      throw new NotFoundException('Party not found');
    }
    if (!canOpenListing(party, false, bookingData.key)) {
      throw new ForbiddenException(
        'This party is private. Ask the host for the link.',
      );
    }
    if (party.ownerId.toString() === guestId.toString()) {
      throw new BadRequestException("You can't book your own party");
    }
    if (bookingData.guests > MAX_BOOKING_GUESTS) {
      throw fieldError(
        'guests',
        `You can book up to ${MAX_BOOKING_GUESTS} guests at a time`,
      );
    }

    const perHour = party.charge_type === ChargeType.HOUR;
    if (perHour && !bookingData.hours) {
      throw fieldError('hours', 'Pick how many hours you are booking');
    }
    const perDay = party.charge_type === ChargeType.DAY;
    if (perDay) {
      if (!bookingData.days) {
        throw fieldError('days', 'Pick how many days you are booking');
      }
      const partyDays = partyLengthInDays(party.start_date, party.end_date);
      if (bookingData.days > partyDays) {
        throw fieldError(
          'days',
          `This party only runs for ${partyDays} day${partyDays === 1 ? '' : 's'}`,
        );
      }
    }

    await this.reconcileExpiredPartyHolds(party._id);

    const now = new Date();
    const existing = await this.partyBookingModel
      .findOne({
        partyId: party._id,
        guestId: new Types.ObjectId(guestId),
        $or: [
          {
            status: {
              $in: [BookingStatus.PENDING, BookingStatus.CONFIRMED],
            },
          },
          {
            status: BookingStatus.AWAITING_PAYMENT,
            hold_expires_at: { $gt: now },
          },
        ],
      })
      .select('status')
      .lean()
      .exec();
    if (existing) {
      throw new ConflictException(
        existing.status === BookingStatus.PENDING
          ? 'You already asked to book this party. Wait for the host to reply.'
          : existing.status === BookingStatus.AWAITING_PAYMENT
            ? 'You already have an unpaid checkout for this party. Complete payment or wait for it to expire.'
            : 'You already booked this party',
      );
    }

    const spotsLeft =
      (party.guest_capacity ?? 0) - (await this.confirmedSpots(party._id));
    if (bookingData.guests > spotsLeft) {
      throw new ConflictException(
        spotsLeft > 0
          ? `Only ${spotsText(spotsLeft)} left for this party`
          : 'This party is fully booked',
      );
    }

    const friends = bookingData.friends ?? [];
    assertFriends(bookingData.guests, friends);
    const guest = await this.findPerson(guestId);
    if (!guest) throw new NotFoundException('User not found');

    // A private link is not enough. The host has to accept before anyone gets a code.
    const isPrivate = party.visibility === Visibility.PRIVATE;
    const isRequest = party.booking_setting === 'approve-first' || isPrivate;
    const freeRsvp = String(party.is_ticket_sales) === 'false';
    if (bookingData.without_ticket && !freeRsvp) {
      throw new BadRequestException('This party needs a ticket');
    }
    let price = party.price ?? 0;
    let ticketName: string | undefined;
    let ticketNames: string[] | undefined;
    if (!bookingData.without_ticket) {
      const pickedNames = (
        bookingData.ticket_names?.length
          ? bookingData.ticket_names
          : bookingData.ticket_name
            ? [bookingData.ticket_name]
            : []
      ).slice(0, 3);
      if (pickedNames.length) {
        const sold = await this.soldByTicket(party._id);
        const options = party.ticket_options ?? [];
        let unit = 0;
        const resolved: string[] = [];
        const seen = new Set<string>();
        for (const picked of pickedNames) {
          if (picked === '') {
            if (seen.has('')) {
              throw fieldError(
                'ticket_names',
                'The main ticket can only be picked once',
              );
            }
            seen.add('');
            unit += party.price ?? 0;
            resolved.push('');
            continue;
          }
          const key = picked.toLowerCase();
          if (seen.has(key)) {
            throw fieldError(
              'ticket_names',
              'Each ticket can only be picked once',
            );
          }
          seen.add(key);
          const option = options.find(
            (item) => item.name.toLowerCase() === key,
          );
          if (!option) {
            throw fieldError(
              pickedNames.length > 1 ? 'ticket_names' : 'ticket_name',
              'That ticket is not on this party',
            );
          }
          const taken = sold.get(option.name.toLowerCase()) ?? 0;
          const left = option.available - taken;
          if (bookingData.guests > left) {
            throw new ConflictException(
              left > 0
                ? `Only ${spotsText(left)} of ${option.name} left`
                : `${option.name} is sold out`,
            );
          }
          unit += option.price;
          resolved.push(option.name);
        }
        price = unit;
        ticketNames = resolved;
        ticketName = resolved.find((name) => name !== '') || undefined;
      }
    }
    if (bookingData.without_ticket) price = 0;

    const total = perHour
      ? price * (bookingData.hours ?? 1)
      : perDay
        ? price * (bookingData.days ?? 1)
        : price * bookingData.guests;
    const isPaid = total > 0 && !bookingData.without_ticket;
    const usdAmountMinor = isPaid
      ? this.computeUsdAmountMinor(total)
      : undefined;
    const holdExpiresAt = isPaid
      ? new Date(Date.now() + this.holdMinutes * 60_000)
      : undefined;

    const bookingId = new Types.ObjectId();
    const booking = await new this.partyBookingModel({
      _id: bookingId,
      partyId: party._id,
      guestId: new Types.ObjectId(guestId),
      hostId: party.ownerId,
      guests: bookingData.guests,
      hours: perHour ? bookingData.hours : undefined,
      days: perDay ? bookingData.days : undefined,
      total,
      status: isPaid
        ? BookingStatus.AWAITING_PAYMENT
        : isRequest
          ? BookingStatus.PENDING
          : BookingStatus.CONFIRMED,
      respond_by: isPaid
        ? undefined
        : isRequest
          ? partyRespondBy(party)
          : undefined,
      checkout_attempt: isPaid ? 1 : 0,
      merchant_order_id: isPaid ? `party_${bookingId.toString()}_1` : undefined,
      hold_expires_at: holdExpiresAt,
      usd_amount_minor: usdAmountMinor,
      note: bookingData.note,
      tickets: makeTickets(guest, bookingData.guests, friends),
      title: party.title,
      image: party.images?.[0],
      location: party.location,
      rules: party.party_rules,
      start_date: party.start_date,
      end_date: party.end_date,
      start_time: party.start_time,
      charge_type: party.charge_type,
      price,
      ticket_name: ticketName,
      ticket_names: ticketNames,
    }).save();

    if (
      booking.status === BookingStatus.CONFIRMED ||
      booking.status === BookingStatus.AWAITING_PAYMENT
    ) {
      await this.checkPartyCapacityRace(party, booking, ticketNames);
    }

    if (!isPaid) {
      this.notifyBooked({ kind: 'party', booking }, isPrivate);
      return withCodesIfConfirmed(this.toPlainBooking(booking));
    }

    return this.initiatePedxoCheckout('party', booking, 1, holdExpiresAt!);
  }

  async bookProperty(guestId: string, bookingData: CreatePropertyBookingDto) {
    const property = await this.propertyModel
      .findById(bookingData.propertyId)
      .select('+private_key')
      .exec();
    if (!property || property.status !== PropertyStatus.PUBLISHED) {
      throw new NotFoundException('Property not found');
    }
    if (!canOpenListing(property, false, bookingData.key)) {
      throw new ForbiddenException(
        'This place is private. Ask the host for the link.',
      );
    }
    if (property.ownerId.toString() === guestId.toString()) {
      throw new BadRequestException("You can't book your own place");
    }
    if (bookingData.guests > MAX_BOOKING_GUESTS) {
      throw fieldError(
        'guests',
        `You can book up to ${MAX_BOOKING_GUESTS} guests at a time`,
      );
    }
    if (
      property.guest_capacity &&
      bookingData.guests > property.guest_capacity
    ) {
      throw fieldError(
        'guests',
        `This place fits up to ${property.guest_capacity} guests`,
      );
    }
    const friends = bookingData.friends ?? [];
    assertFriends(bookingData.guests, friends);

    const { startAt, endAt, hours, dayCount } = this.bookingTimes(
      property.charge_type,
      bookingData,
    );

    const blockedDay = blockedDayIn(
      property.blocked_dates ?? [],
      startAt,
      endAt,
    );
    if (blockedDay) {
      throw fieldError(
        'date',
        `The host isn't taking bookings on ${readableDate(blockedDay)}. Pick another day.`,
      );
    }

    await this.reconcileExpiredPropertyHolds(property._id);
    await this.assertPropertyFree(
      property._id,
      startAt,
      endAt,
      undefined,
      property.charge_type,
    );

    const now = new Date();
    const window = bookingWindow(property.charge_type, startAt, endAt);
    const isHourly = property.charge_type === PropertyChargeType.HOUR;
    const alreadyAsked = await this.propertyBookingModel
      .findOne({
        propertyId: property._id,
        guestId: new Types.ObjectId(guestId),
        $or: [
          { status: BookingStatus.PENDING },
          {
            status: BookingStatus.AWAITING_PAYMENT,
            hold_expires_at: { $gt: now },
          },
        ],
        start_at: { $lt: window.to },
        end_at: { $gt: window.from },
      })
      .select('status')
      .lean()
      .exec();
    if (alreadyAsked) {
      throw new ConflictException(
        alreadyAsked.status === BookingStatus.AWAITING_PAYMENT
          ? `You already have an unpaid checkout for this ${isHourly ? 'time slot' : 'day'}. Complete payment or wait for it to expire.`
          : `You already sent a request for this ${isHourly ? 'time slot' : 'day'}. Wait for the host to reply.`,
      );
    }

    const guest = await this.findPerson(guestId);
    if (!guest) throw new NotFoundException('User not found');

    const isRequest = property.booking_setting !== 'instant';
    const price = property.price ?? 0;
    const total =
      property.charge_type === PropertyChargeType.HOUR
        ? price * hours
        : property.charge_type === PropertyChargeType.DAY
          ? price * (dayCount ?? 1)
          : price * bookingData.guests;
    const isPaid = total > 0;
    const usdAmountMinor = isPaid
      ? this.computeUsdAmountMinor(total)
      : undefined;
    const holdExpiresAt = isPaid
      ? new Date(Date.now() + this.holdMinutes * 60_000)
      : undefined;

    const bookingId = new Types.ObjectId();
    const booking = await new this.propertyBookingModel({
      _id: bookingId,
      propertyId: property._id,
      guestId: new Types.ObjectId(guestId),
      hostId: property.ownerId,
      guests: bookingData.guests,
      start_at: startAt,
      end_at: endAt,
      hours,
      days: dayCount,
      total,
      status: isPaid
        ? BookingStatus.AWAITING_PAYMENT
        : isRequest
          ? BookingStatus.PENDING
          : BookingStatus.CONFIRMED,
      // A day booking for today has already started, the host gets until the end of it.
      respond_by: isPaid
        ? undefined
        : isRequest
          ? startAt > new Date()
            ? startAt
            : endAt
          : undefined,
      checkout_attempt: isPaid ? 1 : 0,
      merchant_order_id: isPaid
        ? `property_${bookingId.toString()}_1`
        : undefined,
      hold_expires_at: holdExpiresAt,
      usd_amount_minor: usdAmountMinor,
      note: bookingData.note,
      tickets: makeTickets(guest, bookingData.guests, friends),
      title: property.title,
      image: property.images?.[0],
      location: property.location,
      rules: property.property_rules,
      charge_type: property.charge_type,
      price,
    }).save();

    if (
      booking.status === BookingStatus.CONFIRMED ||
      booking.status === BookingStatus.AWAITING_PAYMENT
    ) {
      await this.checkPropertyOverlapRace(property._id, booking);
    }

    if (!isPaid) {
      this.notifyBooked({ kind: 'home', booking });
      return withCodesIfConfirmed(this.toPlainBooking(booking));
    }

    return this.initiatePedxoCheckout('property', booking, 1, holdExpiresAt!);
  }

  private async checkPartyCapacityRace(
    party: Party,
    booking: PartyBooking,
    ticketNames?: string[],
    ignoreOrder = false,
  ) {
    const now = new Date();
    const idFilter = ignoreOrder ? undefined : { $lte: booking._id };
    if (party.guest_capacity !== undefined && party.guest_capacity !== null) {
      const [taken] = await this.partyBookingModel.aggregate<{
        guests: number;
      }>([
        {
          $match: {
            partyId: party._id,
            ...(idFilter ? { _id: idFilter } : {}),
            ...heldBookingMatch(now),
          },
        },
        { $group: { _id: null, guests: { $sum: '$guests' } } },
      ]);
      if ((taken?.guests ?? 0) > party.guest_capacity) {
        await this.cleanupFailedPartySave(booking, ignoreOrder);
        throw new ConflictException('This party is fully booked');
      }
    }

    const named = (ticketNames ?? []).filter((name) => name !== '');
    if (!named.length) return;
    const sold = await this.soldByTicket(party._id, undefined, idFilter);
    const options = party.ticket_options ?? [];
    for (const name of named) {
      const option = options.find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
      if (!option) continue;
      const taken = sold.get(option.name.toLowerCase()) ?? 0;
      if (taken > option.available) {
        await this.cleanupFailedPartySave(booking, ignoreOrder);
        throw new ConflictException(`${option.name} is sold out`);
      }
    }
  }

  private async cleanupFailedPartySave(
    booking: PartyBooking,
    revertOnly: boolean,
  ) {
    if (revertOnly) {
      await this.partyBookingModel
        .findOneAndUpdate(
          { _id: booking._id, status: BookingStatus.AWAITING_PAYMENT },
          {
            $set: {
              status: BookingStatus.PAYMENT_FAILED,
              payment_status: 'failed',
              last_payment_error: 'Spots were taken before checkout resumed',
            },
            $unset: { hold_expires_at: 1 },
          },
        )
        .exec();
      return;
    }
    await this.partyBookingModel.deleteOne({ _id: booking._id }).exec();
  }

  private async checkPropertyOverlapRace(
    propertyId: Types.ObjectId,
    booking: PropertyBooking,
    ignoreOrder = false,
  ) {
    const now = new Date();
    const isHourly = booking.charge_type === PropertyChargeType.HOUR;
    const window = bookingWindow(
      booking.charge_type,
      booking.start_at,
      booking.end_at,
    );
    const clash = await this.propertyBookingModel
      .findOne({
        propertyId,
        _id: { $ne: booking._id },
        start_at: { $lt: window.to },
        end_at: { $gt: window.from },
        $or: [
          { status: BookingStatus.CONFIRMED },
          {
            status: BookingStatus.AWAITING_PAYMENT,
            hold_expires_at: { $gt: now },
            ...(ignoreOrder ? {} : { _id: { $lt: booking._id } }),
          },
        ],
      })
      .select('start_at end_at')
      .lean()
      .exec();
    if (!clash) return;

    if (ignoreOrder) {
      await this.propertyBookingModel
        .findOneAndUpdate(
          { _id: booking._id, status: BookingStatus.AWAITING_PAYMENT },
          {
            $set: {
              status: BookingStatus.PAYMENT_FAILED,
              payment_status: 'failed',
              last_payment_error: isHourly
                ? 'Selected hours were taken before checkout resumed'
                : 'Dates were taken before checkout resumed',
            },
            $unset: { hold_expires_at: 1 },
          },
        )
        .exec();
    } else {
      await this.propertyBookingModel.deleteOne({ _id: booking._id }).exec();
    }
    const day = nigeriaDate(
      clash.start_at > window.from ? clash.start_at : window.from,
    );
    if (isHourly) {
      throw new ConflictException(
        `Someone already booked this place from ${clockAt(clash.start_at)} to ${clockAt(clash.end_at)} on ${readableDate(day)}. Pick different hours.`,
      );
    }
    throw new ConflictException(
      `Someone already booked this place on ${readableDate(day)}. Pick another day.`,
    );
  }

  private async initiatePedxoCheckout(
    kind: BookingKind,
    booking: Booking,
    attempt: number,
    holdExpiresAt: Date,
  ) {
    const bookingId = booking._id.toString();
    const merchantOrderId = `${kind}_${bookingId}_${attempt}`;
    const usdAmountMinor = this.computeUsdAmountMinor(booking.total);
    const title = booking.title?.trim() ?? '';
    const baseItem =
      title ||
      (kind === 'party' ? 'Hangaut party booking' : 'Hangaut home booking');
    const [guestPerson, hostPerson] = await Promise.all([
      Promise.resolve(this.findPerson(booking.guestId)).catch(() => null),
      Promise.resolve(this.findPerson(booking.hostId)).catch(() => null),
    ]);
    const guestName = guestPerson
      ? `${guestPerson.firstName ?? ''} ${guestPerson.lastName ?? ''}`.trim() ||
        guestPerson.email ||
        ''
      : '';
    const hostName = hostPerson
      ? `${hostPerson.firstName ?? ''} ${hostPerson.lastName ?? ''}`.trim() ||
        hostPerson.email ||
        ''
      : '';
    const kindLabel = kind === 'party' ? 'ticket' : 'guest';
    const countLabel = `${booking.guests} ${kindLabel}${booking.guests === 1 ? '' : 's'}`;
    const description = (
      guestName
        ? `${baseItem} (${countLabel}) - Client: ${guestName}`
        : `${baseItem} (${countLabel})`
    ).slice(0, 180);
    const merchantNote =
      !hostPerson?.pedxoWalletEmail && hostName
        ? `Host: ${hostName}`.slice(0, 255)
        : undefined;
    const itemName = `${baseItem} (${countLabel})`.slice(0, 120);
    const baseSiteUrl = this.checkoutBaseSiteUrl;
    const successUrl = `${baseSiteUrl}/pay/return?bookingId=${bookingId}&kind=${kind}&result=success`;
    const cancelUrl = `${baseSiteUrl}/pay/return?bookingId=${bookingId}&kind=${kind}&result=cancelled`;

    if (booking.guests > MAX_BOOKING_GUESTS) {
      throw new BadRequestException(
        `Booking exceeds maximum of ${MAX_BOOKING_GUESTS} guests for checkout`,
      );
    }

    try {
      const session = await this.pedxoService.createCheckoutSession({
        merchant_order_id: merchantOrderId,
        usd_amount_minor: usdAmountMinor,
        description,
        items: [{ name: itemName, quantity: booking.guests }],
        expires_at: holdExpiresAt.toISOString(),
        success_url: successUrl,
        cancel_url: cancelUrl,
        ...(merchantNote ? { merchant_note: merchantNote } : {}),
        ...(hostPerson?.pedxoWalletEmail
          ? {
              split: {
                recipient_email: hostPerson.pedxoWalletEmail,
                platform_fee_bps: 1500,
                settlement_hold_days:
                  hostPerson.payoutSchedule === 'monthly' ? 30 : 7,
              },
            }
          : {}),
      });

      const updated = await this.updateBookingRecord(
        kind,
        {
          _id: booking._id,
          status: BookingStatus.AWAITING_PAYMENT,
          checkout_attempt: attempt,
        },
        {
          $set: {
            checkout_session_id: session.id,
            checkout_url: session.checkout_url,
            payment_status: session.status,
            merchant_order_id: merchantOrderId,
            usd_amount_minor: usdAmountMinor,
          },
        },
      );
      const latest = updated ?? booking;
      const plain = withCodesIfConfirmed(this.toPlainBooking(latest));
      return {
        ...plain,
        checkout_url: session.checkout_url,
        checkout_session_id: session.id,
        hold_expires_at: holdExpiresAt,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Checkout initiation failed';
      await this.updateBookingRecord(
        kind,
        {
          _id: booking._id,
          status: BookingStatus.AWAITING_PAYMENT,
          checkout_attempt: attempt,
        },
        {
          $set: {
            status: BookingStatus.PAYMENT_FAILED,
            payment_status: 'failed',
            last_payment_error: message,
            merchant_order_id: merchantOrderId,
          },
          $unset: { hold_expires_at: 1 },
        },
      );
      throw error;
    }
  }

  private async updateBookingRecord(
    kind: BookingKind,
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<Booking | null> {
    if (kind === 'party') {
      return this.partyBookingModel
        .findOneAndUpdate(filter, update, { new: true })
        .exec();
    }
    return this.propertyBookingModel
      .findOneAndUpdate(filter, update, { new: true })
      .exec();
  }

  private async findBookingById(
    kind: BookingKind,
    id: Types.ObjectId | string,
  ): Promise<Booking | null> {
    if (kind === 'party') {
      return this.partyBookingModel.findById(id).exec();
    }
    return this.propertyBookingModel.findById(id).exec();
  }

  /** Places charged per day take whole nights. The rest take a start time and hours, and a longer stay holds those nights too. */
  private bookingTimes(
    chargeType: PropertyChargeType,
    bookingData: CreatePropertyBookingDto,
  ) {
    if (chargeType === PropertyChargeType.DAY) {
      if (!bookingData.days) {
        throw fieldError('days', 'Pick how many days you are booking');
      }
      const startAt = nigeriaDateTime(bookingData.date, '00:00');
      if (nigeriaDate(new Date(startAt)) < nigeriaDate(new Date())) {
        throw fieldError('date', 'Pick today or a day after');
      }
      return {
        startAt,
        endAt: new Date(startAt.getTime() + bookingData.days * DAY_MS),
        hours: bookingData.days * 24,
        dayCount: bookingData.days,
      };
    }

    if (!bookingData.start_time) {
      throw fieldError('start_time', 'Pick a start time');
    }
    if (!bookingData.hours) {
      throw fieldError('hours', 'Pick how many hours you are booking');
    }
    const startAt = nigeriaDateTime(bookingData.date, bookingData.start_time);
    if (startAt <= new Date()) {
      throw fieldError('date', 'Pick a time in the future');
    }
    const paidEnd = new Date(startAt.getTime() + bookingData.hours * HOUR_MS);
    if (chargeType === PropertyChargeType.HOUR) {
      return {
        startAt,
        endAt: paidEnd,
        hours: bookingData.hours,
        dayCount: undefined,
      };
    }
    const nights = bookingData.days ?? 1;
    let endAt = paidEnd;
    let dayCount: number | undefined;
    if (nights > 1) {
      const stayEnd = new Date(
        nigeriaDateTime(bookingData.date, '00:00').getTime() + nights * DAY_MS,
      );
      if (stayEnd > endAt) endAt = stayEnd;
      dayCount = nights;
    }
    return {
      startAt,
      endAt,
      hours: bookingData.hours,
      dayCount,
    };
  }

  /** Upcoming confirmed or actively held times for a property, without any guest details. */
  takenTimes(propertyId: string) {
    if (!isValidObjectId(propertyId)) return [];
    const now = new Date();
    return this.propertyBookingModel
      .find({
        propertyId: new Types.ObjectId(propertyId),
        ...heldBookingMatch(now),
        end_at: { $gt: now },
      })
      .select('start_at end_at -_id')
      .sort({ start_at: 1 })
      .lean()
      .exec();
  }

  /** What the user booked as a guest. */
  async trips(guestId: string) {
    await this.expireRequests();
    const filter = { guestId: new Types.ObjectId(guestId) };
    const [parties, properties] = await Promise.all([
      this.partyBookingModel.find(filter).sort({ createdAt: -1 }).lean().exec(),
      this.propertyBookingModel
        .find(filter)
        .sort({ createdAt: -1 })
        .lean()
        .exec(),
    ]);
    return {
      parties: parties.map(withCodesIfConfirmed),
      properties: properties.map(withCodesIfConfirmed),
    };
  }

  /** Bookings guests made on the user's listings. */
  async reservations(hostId: string) {
    await this.expireRequests();
    const filter = { hostId: new Types.ObjectId(hostId) };
    // Codes stay with the guests, the host checks them in by typing them.
    const [parties, properties] = await Promise.all([
      this.partyBookingModel
        .find(filter)
        .select('-tickets.code')
        .populate('guestId', GUEST_FIELDS)
        .sort({ createdAt: -1 })
        .lean()
        .exec(),
      this.propertyBookingModel
        .find(filter)
        .select('-tickets.code')
        .populate('guestId', GUEST_FIELDS)
        .sort({ createdAt: -1 })
        .lean()
        .exec(),
    ]);
    return { parties, properties };
  }

  async updatePartyBookingStatus(
    userId: string,
    bookingId: string,
    status: BookingStatus,
  ) {
    await this.expireRequests();
    let booking: PartyBooking | null = isValidObjectId(bookingId)
      ? await this.partyBookingModel.findById(bookingId).exec()
      : null;
    if (
      booking &&
      status === BookingStatus.CANCELLED &&
      booking.status === BookingStatus.AWAITING_PAYMENT
    ) {
      const reconciled = await this.reconcileAwaitingBooking('party', booking);
      if (reconciled) {
        booking = reconciled as PartyBooking;
      }
    }

    const hasEnded =
      !!booking?.end_date && partyExpiry(booking.end_date) <= new Date();
    const previousStatus = booking?.status;
    const wasConfirmed = previousStatus === BookingStatus.CONFIRMED;
    this.assertStatusChange(booking, userId, status, hasEnded);

    if (status === BookingStatus.CONFIRMED) {
      await this.assertPartyRoom(booking);
    }

    if (
      status === BookingStatus.CANCELLED &&
      previousStatus === BookingStatus.AWAITING_PAYMENT
    ) {
      if (booking.checkout_session_id) {
        await this.pedxoService.cancelCheckoutSession(
          booking.checkout_session_id,
        );
      }
      booking.hold_expires_at = undefined;
      booking.payment_status = 'cancelled';
    }

    booking.status = status;
    await booking.save();

    if (previousStatus !== BookingStatus.AWAITING_PAYMENT) {
      this.notifyStatus({ kind: 'party', booking }, userId, wasConfirmed);
    }

    if (status === BookingStatus.CONFIRMED) {
      await this.declineWhatNoLongerFits(booking.partyId);
    }
    return withCodesIfConfirmed(this.toPlainBooking(booking));
  }

  async updatePropertyBookingStatus(
    userId: string,
    bookingId: string,
    status: BookingStatus,
  ) {
    await this.expireRequests();
    let booking: PropertyBooking | null = isValidObjectId(bookingId)
      ? await this.propertyBookingModel.findById(bookingId).exec()
      : null;
    if (
      booking &&
      status === BookingStatus.CANCELLED &&
      booking.status === BookingStatus.AWAITING_PAYMENT
    ) {
      const reconciled = await this.reconcileAwaitingBooking(
        'property',
        booking,
      );
      if (reconciled) {
        booking = reconciled as PropertyBooking;
      }
    }

    const previousStatus = booking?.status;
    const wasConfirmed = previousStatus === BookingStatus.CONFIRMED;
    this.assertStatusChange(
      booking,
      userId,
      status,
      !!booking && booking.start_at <= new Date(),
    );

    if (status === BookingStatus.CONFIRMED) {
      await this.assertPropertyFree(
        booking.propertyId,
        booking.start_at,
        booking.end_at,
        booking._id,
        booking.charge_type,
      );
    }

    if (
      status === BookingStatus.CANCELLED &&
      previousStatus === BookingStatus.AWAITING_PAYMENT
    ) {
      if (booking.checkout_session_id) {
        await this.pedxoService.cancelCheckoutSession(
          booking.checkout_session_id,
        );
      }
      booking.hold_expires_at = undefined;
      booking.payment_status = 'cancelled';
    }

    booking.status = status;
    await booking.save();

    if (previousStatus !== BookingStatus.AWAITING_PAYMENT) {
      this.notifyStatus({ kind: 'home', booking }, userId, wasConfirmed);
    }

    if (status === BookingStatus.CONFIRMED) {
      await this.declineClashingPropertyRequests(booking);
    }
    return withCodesIfConfirmed(this.toPlainBooking(booking));
  }

  private async declineClashingPropertyRequests(booking: PropertyBooking) {
    const window = bookingWindow(
      booking.charge_type,
      booking.start_at,
      booking.end_at,
    );
    const clashing = await this.propertyBookingModel
      .find({
        _id: { $ne: booking._id },
        propertyId: booking.propertyId,
        status: BookingStatus.PENDING,
        start_at: { $lt: window.to },
        end_at: { $gt: window.from },
      })
      .select('_id')
      .lean()
      .exec();
    for (const request of clashing) {
      await this.declineRequest('home', request._id, 'day-taken');
    }
  }

  async handlePedxoWebhook(event: PedxoWebhookEvent) {
    const session = event.data;
    if (!session?.id) return;

    const match = await this.locateBookingForSession(
      session.id,
      session.merchant_order_id,
    );
    if (!match) {
      this.logger.warn(
        `Pedxo webhook ${event.type} for unknown session ${session.id}`,
      );
      return;
    }

    const { kind, booking } = match;
    if (
      booking.checkout_session_id &&
      booking.checkout_session_id !== session.id
    ) {
      this.logger.warn(
        `Ignoring stale Pedxo webhook ${event.type} for session ${session.id} (current ${booking.checkout_session_id})`,
      );
      return;
    }
    if (
      booking.merchant_order_id &&
      session.merchant_order_id &&
      booking.merchant_order_id !== session.merchant_order_id
    ) {
      this.logger.warn(
        `Ignoring stale Pedxo webhook ${event.type} for order ${session.merchant_order_id} (current ${booking.merchant_order_id})`,
      );
      return;
    }

    switch (event.type) {
      case 'checkout.paid':
        await this.confirmPaidBooking(kind, booking._id, session);
        break;
      case 'checkout.cancelled':
        await this.releaseUnpaidBooking(
          kind,
          booking._id,
          session.id,
          BookingStatus.CANCELLED,
          'cancelled',
          undefined,
          session.merchant_order_id,
        );
        break;
      case 'checkout.expired':
        await this.releaseUnpaidBooking(
          kind,
          booking._id,
          session.id,
          BookingStatus.EXPIRED,
          'expired',
          undefined,
          session.merchant_order_id,
        );
        break;
      case 'checkout.failed':
        await this.releaseUnpaidBooking(
          kind,
          booking._id,
          session.id,
          BookingStatus.PAYMENT_FAILED,
          'failed',
          'Checkout payment failed',
          session.merchant_order_id,
        );
        break;
      case 'checkout.refunded': {
        const refundedFilter: Record<string, unknown> = {
          _id: booking._id,
          status: BookingStatus.CONFIRMED,
          checkout_session_id: session.id,
        };
        if (session.merchant_order_id) {
          refundedFilter.$or = [
            { merchant_order_id: session.merchant_order_id },
            { merchant_order_id: { $exists: false } },
            { merchant_order_id: null },
          ];
        }
        const refunded = await this.updateBookingRecord(kind, refundedFilter, {
          $set: {
            status: BookingStatus.CANCELLED,
            payment_status: 'refunded',
          },
        });
        if (refunded) {
          const mailItem: AnyBooking =
            kind === 'party'
              ? { kind: 'party', booking: refunded as PartyBooking }
              : { kind: 'home', booking: refunded as PropertyBooking };
          this.notify(mailItem, (guest, host) =>
            cancelledMails(mailItem, guest, host, this.siteUrl, true, true),
          );
        }
        break;
      }
      default:
        this.logger.log(`Ignoring unhandled Pedxo webhook type: ${event.type}`);
    }
  }

  private async locateBookingForSession(
    sessionId: string,
    merchantOrderId?: string,
  ): Promise<{ kind: BookingKind; booking: Booking } | null> {
    const partyBooking = await this.partyBookingModel
      .findOne({ checkout_session_id: sessionId })
      .exec();
    if (partyBooking) return { kind: 'party', booking: partyBooking };

    const propertyBooking = await this.propertyBookingModel
      .findOne({ checkout_session_id: sessionId })
      .exec();
    if (propertyBooking) return { kind: 'property', booking: propertyBooking };

    const orderMatch = merchantOrderId?.match(
      /^(party|property)_([a-f0-9]{24})_\d+$/i,
    );
    if (!orderMatch) return null;
    const kind = orderMatch[1].toLowerCase() as BookingKind;
    const bookingId = orderMatch[2];
    const booking = await this.findBookingById(kind, bookingId);
    return booking ? { kind, booking } : null;
  }

  private sessionMatchFilter(
    session: PedxoCheckoutSession,
  ): Record<string, unknown> {
    const sessionClause: Record<string, unknown> = session.merchant_order_id
      ? {
          $or: [
            { checkout_session_id: session.id },
            {
              $or: [
                { checkout_session_id: { $exists: false } },
                { checkout_session_id: null },
              ],
              merchant_order_id: session.merchant_order_id,
            },
          ],
        }
      : { checkout_session_id: session.id };

    if (!session.merchant_order_id) {
      return sessionClause;
    }

    return {
      $and: [
        sessionClause,
        {
          $or: [
            { merchant_order_id: session.merchant_order_id },
            { merchant_order_id: { $exists: false } },
            { merchant_order_id: null },
          ],
        },
      ],
    };
  }

  private async confirmPaidBooking(
    kind: BookingKind,
    bookingId: Types.ObjectId,
    session: PedxoCheckoutSession,
  ): Promise<Booking | null> {
    const now = new Date();
    const paidFields: Record<string, unknown> = {
      status: BookingStatus.CONFIRMED,
      checkout_session_id: session.id,
      payment_status: 'paid',
      paid_at: session.paid_at ? new Date(session.paid_at) : now,
    };
    if (session.checkout_url) paidFields.checkout_url = session.checkout_url;
    if (session.paid_currency) paidFields.paid_currency = session.paid_currency;
    if (
      session.paid_amount_minor !== undefined &&
      session.paid_amount_minor !== null
    ) {
      paidFields.paid_amount_minor = session.paid_amount_minor;
    }
    if (session.payment_reference) {
      paidFields.payment_reference = session.payment_reference;
    }

    const sessionFilter = this.sessionMatchFilter(session);
    const updated = await this.updateBookingRecord(
      kind,
      {
        _id: bookingId,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: { $gt: now },
        ...sessionFilter,
      },
      {
        $set: paidFields,
        $unset: { hold_expires_at: 1, last_payment_error: 1 },
      },
    );

    if (updated) {
      await this.onBookingConfirmed(kind, updated);
      return updated;
    }

    const current = await this.findBookingById(kind, bookingId);
    if (!current || current.status === BookingStatus.CONFIRMED) {
      return current;
    }

    const sessionMatchesCurrent =
      current.checkout_session_id === session.id ||
      (!current.checkout_session_id &&
        Boolean(session.merchant_order_id) &&
        current.merchant_order_id === session.merchant_order_id);
    const orderMatchesCurrent =
      !current.merchant_order_id ||
      !session.merchant_order_id ||
      current.merchant_order_id === session.merchant_order_id;
    const recoverable =
      (current.status === BookingStatus.AWAITING_PAYMENT ||
        current.status === BookingStatus.EXPIRED ||
        current.status === BookingStatus.PAYMENT_FAILED ||
        current.status === BookingStatus.CANCELLED) &&
      sessionMatchesCurrent &&
      orderMatchesCurrent;
    if (!recoverable) {
      return current;
    }

    const stillFree = await this.isBookingSlotStillFree(kind, current);
    if (!stillFree) {
      this.logger.warn(
        `Pedxo session ${session.id} paid after hold expired and capacity filled for ${kind} booking ${bookingId.toString()}`,
      );
      await this.updateBookingRecord(
        kind,
        { _id: current._id, status: current.status, ...sessionFilter },
        {
          $set: {
            ...(current.status === BookingStatus.AWAITING_PAYMENT
              ? { status: BookingStatus.EXPIRED }
              : {}),
            payment_status: 'paid',
            paid_at: paidFields.paid_at,
            ...(session.paid_currency
              ? { paid_currency: session.paid_currency }
              : {}),
            ...(session.paid_amount_minor !== undefined &&
            session.paid_amount_minor !== null
              ? { paid_amount_minor: session.paid_amount_minor }
              : {}),
            ...(session.payment_reference
              ? { payment_reference: session.payment_reference }
              : {}),
            last_payment_error:
              'Payment settled after hold expired and listing capacity was filled',
          },
          ...(current.status === BookingStatus.AWAITING_PAYMENT
            ? { $unset: { hold_expires_at: 1 } }
            : {}),
        },
      );
      return this.findBookingById(kind, bookingId);
    }

    const lateConfirmed = await this.updateBookingRecord(
      kind,
      {
        _id: current._id,
        status: current.status,
        ...sessionFilter,
      },
      {
        $set: paidFields,
        $unset: { hold_expires_at: 1, last_payment_error: 1 },
      },
    );
    if (lateConfirmed) {
      await this.onBookingConfirmed(kind, lateConfirmed);
      return lateConfirmed;
    }
    return this.findBookingById(kind, bookingId);
  }

  private async isBookingSlotStillFree(
    kind: BookingKind,
    booking: Booking,
  ): Promise<boolean> {
    if (kind === 'party') {
      const partyBooking = booking as PartyBooking;
      try {
        await this.assertPartyRoom(partyBooking);
        return true;
      } catch (error) {
        if (error instanceof ConflictException) return false;
        throw error;
      }
    }

    const propertyBooking = booking as PropertyBooking;
    try {
      await this.assertPropertyFree(
        propertyBooking.propertyId,
        propertyBooking.start_at,
        propertyBooking.end_at,
        propertyBooking._id,
        propertyBooking.charge_type,
      );
      return true;
    } catch (error) {
      if (error instanceof ConflictException) return false;
      throw error;
    }
  }

  private async onBookingConfirmed(kind: BookingKind, booking: Booking) {
    if (kind === 'party') {
      const partyBooking = booking as PartyBooking;
      this.notifyBooked({ kind: 'party', booking: partyBooking }, false);
      await this.declineWhatNoLongerFits(partyBooking.partyId);
    } else {
      const propertyBooking = booking as PropertyBooking;
      this.notifyBooked({ kind: 'home', booking: propertyBooking }, false);
      await this.declineClashingPropertyRequests(propertyBooking);
    }
  }

  private releaseUnpaidBooking(
    kind: BookingKind,
    bookingId: Types.ObjectId,
    sessionId: string | undefined,
    targetStatus:
      | BookingStatus.CANCELLED
      | BookingStatus.EXPIRED
      | BookingStatus.PAYMENT_FAILED,
    paymentStatus: string,
    errorMessage?: string,
    merchantOrderId?: string,
  ): Promise<Booking | null> {
    const filter: Record<string, unknown> = {
      _id: bookingId,
      status: BookingStatus.AWAITING_PAYMENT,
    };
    const andClauses: Array<Record<string, unknown>> = [];
    if (sessionId) {
      filter.checkout_session_id = sessionId;
    } else {
      andClauses.push(
        {
          $or: [
            { checkout_session_id: { $exists: false } },
            { checkout_session_id: null },
          ],
        },
        { hold_expires_at: { $lte: new Date() } },
      );
    }
    if (merchantOrderId) {
      andClauses.push({
        $or: [
          { merchant_order_id: merchantOrderId },
          { merchant_order_id: { $exists: false } },
          { merchant_order_id: null },
        ],
      });
    }
    if (andClauses.length) {
      filter.$and = andClauses;
    }
    return this.updateBookingRecord(kind, filter, {
      $set: {
        status: targetStatus,
        payment_status: paymentStatus,
        ...(errorMessage ? { last_payment_error: errorMessage } : {}),
      },
      $unset: { hold_expires_at: 1 },
    });
  }

  private async reconcileAwaitingBooking(
    kind: BookingKind,
    booking: Booking,
  ): Promise<Booking | null> {
    if (booking.status !== BookingStatus.AWAITING_PAYMENT) {
      return booking;
    }
    const now = new Date();
    if (!booking.checkout_session_id) {
      if (booking.hold_expires_at && booking.hold_expires_at <= now) {
        return this.releaseUnpaidBooking(
          kind,
          booking._id,
          undefined,
          BookingStatus.EXPIRED,
          'expired',
          undefined,
          booking.merchant_order_id,
        );
      }
      return booking;
    }
    if (!this.pedxoService.isConfigured()) {
      return booking;
    }

    let session: PedxoCheckoutSession;
    try {
      session = await this.pedxoService.getCheckoutSession(
        booking.checkout_session_id,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to poll Pedxo session ${booking.checkout_session_id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return booking;
    }

    switch (session.status) {
      case 'paid':
        return this.confirmPaidBooking(kind, booking._id, session);
      case 'cancelled':
        return this.releaseUnpaidBooking(
          kind,
          booking._id,
          session.id,
          BookingStatus.CANCELLED,
          'cancelled',
          undefined,
          session.merchant_order_id ?? booking.merchant_order_id,
        );
      case 'expired':
        return this.releaseUnpaidBooking(
          kind,
          booking._id,
          session.id,
          BookingStatus.EXPIRED,
          'expired',
          undefined,
          session.merchant_order_id ?? booking.merchant_order_id,
        );
      case 'pending': {
        const localExpired =
          !!booking.hold_expires_at && booking.hold_expires_at <= now;
        const remoteExpired = new Date(session.expires_at) <= now;
        if (localExpired && remoteExpired) {
          return this.releaseUnpaidBooking(
            kind,
            booking._id,
            session.id,
            BookingStatus.EXPIRED,
            'expired',
            undefined,
            session.merchant_order_id ?? booking.merchant_order_id,
          );
        }
        return booking;
      }
      default:
        return booking;
    }
  }

  async getPaymentStatus(userId: string, rawKind: string, bookingId: string) {
    const kind = this.normalizeKind(rawKind);
    const existing = isValidObjectId(bookingId)
      ? await this.findBookingById(kind, bookingId)
      : null;
    const isGuest = existing?.guestId.toString() === userId.toString();
    const isHost = existing?.hostId.toString() === userId.toString();
    if (!existing || (!isGuest && !isHost)) {
      throw new NotFoundException('Booking not found');
    }

    const latest =
      existing.status === BookingStatus.AWAITING_PAYMENT
        ? ((await this.reconcileAwaitingBooking(kind, existing)) ?? existing)
        : existing;
    const plain = withCodesIfConfirmed(this.toPlainBooking(latest));
    return {
      booking: plain,
      status: latest.status,
      checkout_status: latest.payment_status ?? null,
      checkout_url: latest.checkout_url ?? null,
      hold_expires_at: latest.hold_expires_at ?? null,
    };
  }

  async retryCheckout(userId: string, rawKind: string, bookingId: string) {
    const kind = this.normalizeKind(rawKind);
    const existing = isValidObjectId(bookingId)
      ? await this.findBookingById(kind, bookingId)
      : null;
    if (!existing || existing.guestId.toString() !== userId.toString()) {
      throw new NotFoundException('Booking not found');
    }
    if (existing.total <= 0) {
      throw new BadRequestException('Free bookings do not require checkout');
    }

    const current =
      existing.status === BookingStatus.AWAITING_PAYMENT
        ? ((await this.reconcileAwaitingBooking(kind, existing)) ?? existing)
        : existing;

    if (current.status === BookingStatus.CONFIRMED) {
      throw new ConflictException('Booking is already confirmed');
    }
    if (
      current.status === BookingStatus.PENDING ||
      current.status === BookingStatus.DECLINED
    ) {
      throw new BadRequestException(
        `This booking is ${current.status}, checkout cannot be started`,
      );
    }

    const now = new Date();
    if (
      current.status === BookingStatus.AWAITING_PAYMENT &&
      current.hold_expires_at &&
      current.hold_expires_at > now &&
      current.checkout_url &&
      current.checkout_session_id
    ) {
      if (kind === 'property') {
        const propBooking = current as PropertyBooking;
        if (
          propBooking.charge_type &&
          this.isPropertyBookingPast(propBooking, propBooking.charge_type, now)
        ) {
          throw new BadRequestException(
            'This booking date has already passed; please create a new booking',
          );
        }
      }
      return {
        booking: withCodesIfConfirmed(this.toPlainBooking(current)),
        checkout_url: current.checkout_url,
        checkout_session_id: current.checkout_session_id,
        hold_expires_at: current.hold_expires_at,
      };
    }

    const usdAmountMinor =
      current.usd_amount_minor ?? this.computeUsdAmountMinor(current.total);
    const holdExpiresAt = new Date(Date.now() + this.holdMinutes * 60_000);
    const nextAttempt = (current.checkout_attempt ?? 0) + 1;
    const merchantOrderId = `${kind}_${current._id.toString()}_${nextAttempt}`;

    let partyForRace: Party | null = null;
    let ticketNamesForRace: string[] | undefined;

    if (kind === 'party') {
      const partyBooking = current as PartyBooking;
      const party = await this.partyModel.findById(partyBooking.partyId).exec();
      const hasEnded = !!party?.expires_at && party.expires_at <= now;
      if (!party || party.status === PartyStatus.DRAFT || hasEnded) {
        throw new NotFoundException('Party not found');
      }

      const duplicate = await this.partyBookingModel
        .findOne({
          _id: { $ne: partyBooking._id },
          partyId: party._id,
          guestId: new Types.ObjectId(userId),
          $or: [
            {
              status: {
                $in: [BookingStatus.PENDING, BookingStatus.CONFIRMED],
              },
            },
            {
              status: BookingStatus.AWAITING_PAYMENT,
              hold_expires_at: { $gt: now },
            },
          ],
        })
        .select('_id')
        .lean()
        .exec();
      if (duplicate) {
        throw new ConflictException(
          'You already have an active booking for this party',
        );
      }

      await this.assertPartyRoom(partyBooking);
      partyForRace = party;
      const names = this.bookingTicketNames(partyBooking);
      ticketNamesForRace = names.length ? names : undefined;
    } else {
      const propertyBooking = current as PropertyBooking;
      const property = await this.propertyModel
        .findById(propertyBooking.propertyId)
        .exec();
      if (!property || property.status !== PropertyStatus.PUBLISHED) {
        throw new NotFoundException('Property not found');
      }
      if (
        this.isPropertyBookingPast(
          propertyBooking,
          property.charge_type ?? propertyBooking.charge_type,
          now,
        )
      ) {
        throw new BadRequestException(
          'This booking date has already passed; please create a new booking',
        );
      }
      const blockedDay = blockedDayIn(
        property.blocked_dates ?? [],
        propertyBooking.start_at,
        propertyBooking.end_at,
      );
      if (blockedDay) {
        throw fieldError(
          'date',
          `The host isn't taking bookings on ${readableDate(blockedDay)}. Pick another day.`,
        );
      }

      const effectiveChargeType =
        property.charge_type ?? propertyBooking.charge_type;
      await this.assertPropertyFree(
        property._id,
        propertyBooking.start_at,
        propertyBooking.end_at,
        propertyBooking._id,
        effectiveChargeType,
      );

      const window = bookingWindow(
        effectiveChargeType,
        propertyBooking.start_at,
        propertyBooking.end_at,
      );
      const duplicate = await this.propertyBookingModel
        .findOne({
          _id: { $ne: propertyBooking._id },
          propertyId: property._id,
          guestId: new Types.ObjectId(userId),
          $or: [
            { status: BookingStatus.PENDING },
            {
              status: BookingStatus.AWAITING_PAYMENT,
              hold_expires_at: { $gt: now },
            },
          ],
          start_at: { $lt: window.to },
          end_at: { $gt: window.from },
        })
        .select('_id')
        .lean()
        .exec();
      if (duplicate) {
        throw new ConflictException(
          effectiveChargeType === PropertyChargeType.HOUR
            ? 'You already have an active checkout or request for this time slot'
            : 'You already have an active checkout or request for this day',
        );
      }
    }

    if (
      current.status === BookingStatus.AWAITING_PAYMENT &&
      current.checkout_session_id
    ) {
      await this.pedxoService.cancelCheckoutSession(
        current.checkout_session_id,
      );
    }

    const updated = await this.updateBookingRecord(
      kind,
      { _id: current._id, status: current.status },
      {
        $set: {
          status: BookingStatus.AWAITING_PAYMENT,
          checkout_attempt: nextAttempt,
          merchant_order_id: merchantOrderId,
          hold_expires_at: holdExpiresAt,
          usd_amount_minor: usdAmountMinor,
        },
        $unset: {
          last_payment_error: 1,
          checkout_session_id: 1,
          checkout_url: 1,
          payment_status: 1,
        },
      },
    );
    if (!updated) {
      throw new ConflictException(
        'Booking state changed while starting checkout; please refresh',
      );
    }

    if (kind === 'party' && partyForRace) {
      await this.checkPartyCapacityRace(
        partyForRace,
        updated as PartyBooking,
        ticketNamesForRace,
        true,
      );
    } else if (kind === 'property') {
      const propBooking = updated as PropertyBooking;
      await this.checkPropertyOverlapRace(
        propBooking.propertyId,
        propBooking,
        true,
      );
    }

    const result = await this.initiatePedxoCheckout(
      kind,
      updated,
      nextAttempt,
      holdExpiresAt,
    );
    const {
      checkout_url,
      checkout_session_id,
      hold_expires_at,
      ...bookingFields
    } = result;
    return {
      booking: bookingFields,
      checkout_url,
      checkout_session_id,
      hold_expires_at,
    };
  }

  /** Closes requests the host didn't answer in time and reconciles expired payment holds. */
  expireRequests() {
    this.expiring ??= this.closeUnanswered().finally(() => {
      this.expiring = undefined;
    });
    return this.expiring;
  }

  private async closeUnanswered() {
    const now = new Date();
    const [parties, homes, expiredPartyHolds, expiredPropertyHolds] =
      await Promise.all([
        this.partyBookingModel
          .find({ status: BookingStatus.PENDING, respond_by: { $lte: now } })
          .select('_id')
          .lean()
          .exec(),
        // Older requests have no respond_by, they go when the booking starts.
        this.propertyBookingModel
          .find({
            status: BookingStatus.PENDING,
            $or: [
              { respond_by: { $lte: now } },
              { respond_by: { $exists: false }, start_at: { $lte: now } },
            ],
          })
          .select('_id')
          .lean()
          .exec(),
        this.partyBookingModel
          .find({
            status: BookingStatus.AWAITING_PAYMENT,
            hold_expires_at: { $lte: now },
          })
          .exec(),
        this.propertyBookingModel
          .find({
            status: BookingStatus.AWAITING_PAYMENT,
            hold_expires_at: { $lte: now },
          })
          .exec(),
      ]);
    for (const { _id } of parties) {
      await this.declineRequest('party', _id, 'no-answer');
    }
    for (const { _id } of homes) {
      await this.declineRequest('home', _id, 'no-answer');
    }
    for (const hold of expiredPartyHolds) {
      await this.reconcileExpiredHold('party', hold);
    }
    for (const hold of expiredPropertyHolds) {
      await this.reconcileExpiredHold('property', hold);
    }
  }

  private async reconcileExpiredPartyHolds(partyId: Types.ObjectId) {
    const expired = await this.partyBookingModel
      .find({
        partyId,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: { $lte: new Date() },
      })
      .exec();
    for (const hold of expired) {
      await this.reconcileExpiredHold('party', hold);
    }
  }

  private async reconcileExpiredPropertyHolds(propertyId: Types.ObjectId) {
    const expired = await this.propertyBookingModel
      .find({
        propertyId,
        status: BookingStatus.AWAITING_PAYMENT,
        hold_expires_at: { $lte: new Date() },
      })
      .exec();
    for (const hold of expired) {
      await this.reconcileExpiredHold('property', hold);
    }
  }

  private async reconcileExpiredHold(kind: BookingKind, booking: Booking) {
    if (!booking.checkout_session_id) {
      await this.releaseUnpaidBooking(
        kind,
        booking._id,
        undefined,
        BookingStatus.EXPIRED,
        'expired',
        undefined,
        booking.merchant_order_id,
      );
      return;
    }

    if (!this.pedxoService.isConfigured()) {
      this.logger.warn(
        `Pedxo key unconfigured while expiring ${kind} booking ${booking._id.toString()}`,
      );
      await this.releaseUnpaidBooking(
        kind,
        booking._id,
        booking.checkout_session_id,
        BookingStatus.EXPIRED,
        'expired',
        undefined,
        booking.merchant_order_id,
      );
      return;
    }

    let session: PedxoCheckoutSession;
    try {
      session = await this.pedxoService.getCheckoutSession(
        booking.checkout_session_id,
      );
    } catch (error) {
      this.logger.warn(
        `Skipping expiration of ${kind} booking ${booking._id.toString()} while Pedxo unreachable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    if (session.status === 'paid') {
      await this.confirmPaidBooking(kind, booking._id, session);
      return;
    }
    if (session.status === 'cancelled') {
      await this.releaseUnpaidBooking(
        kind,
        booking._id,
        session.id,
        BookingStatus.CANCELLED,
        'cancelled',
        undefined,
        session.merchant_order_id ?? booking.merchant_order_id,
      );
      return;
    }
    if (session.status === 'pending') {
      await this.pedxoService.cancelCheckoutSession(session.id);
    }
    await this.releaseUnpaidBooking(
      kind,
      booking._id,
      session.id,
      BookingStatus.EXPIRED,
      'expired',
      undefined,
      session.merchant_order_id ?? booking.merchant_order_id,
    );
  }

  /** Only touches it if it's still waiting, so the guest never gets two emails. */
  private async declineRequest(
    kind: Kind,
    id: Types.ObjectId,
    reason: DeclineReason,
  ) {
    const filter = { _id: id, status: BookingStatus.PENDING };
    const update = { $set: { status: BookingStatus.DECLINED } };
    let item: AnyBooking | undefined;
    if (kind === 'party') {
      const booking = await this.partyBookingModel
        .findOneAndUpdate(filter, update, { new: true })
        .exec();
      if (booking) item = { kind, booking };
    } else {
      const booking = await this.propertyBookingModel
        .findOneAndUpdate(filter, update, { new: true })
        .exec();
      if (booking) item = { kind, booking };
    }
    if (!item) return;
    const declined = item;
    this.notify(declined, (guest, host) =>
      declinedMails(declined, guest, host, this.siteUrl, reason),
    );
  }

  private async confirmedSpots(
    partyId: Types.ObjectId,
    leaveOut?: Types.ObjectId,
  ) {
    const [taken] = await this.partyBookingModel.aggregate<{ guests: number }>([
      {
        $match: {
          partyId,
          ...heldBookingMatch(new Date()),
          ...(leaveOut ? { _id: { $ne: leaveOut } } : {}),
        },
      },
      { $group: { _id: null, guests: { $sum: '$guests' } } },
    ]);
    return taken?.guests ?? 0;
  }

  private async partySpotsLeft(
    partyId: Types.ObjectId,
    leaveOut?: Types.ObjectId,
  ) {
    const party = await this.partyModel
      .findById(partyId)
      .select('guest_capacity')
      .lean()
      .exec();
    if (!party?.guest_capacity) return undefined;
    return (
      party.guest_capacity - (await this.confirmedSpots(partyId, leaveOut))
    );
  }

  /** Ticket names on a booking, including older ones that only stored ticket_name. */
  private bookingTicketNames(booking: {
    ticket_name?: string | null;
    ticket_names?: string[] | null;
  }) {
    if (booking.ticket_names?.length) return booking.ticket_names;
    if (booking.ticket_name) return [booking.ticket_name];
    return [];
  }

  /** How many confirmed or held spots each extra ticket has used. */
  private async soldByTicket(
    partyId: Types.ObjectId,
    leaveOut?: Types.ObjectId,
    idFilter?: Record<string, unknown>,
  ) {
    const rows = await this.partyBookingModel.aggregate<{
      _id: string;
      guests: number;
    }>([
      {
        $match: {
          partyId,
          ...(leaveOut ? { _id: { $ne: leaveOut } } : {}),
          ...(idFilter ? { _id: idFilter } : {}),
          $and: [
            heldBookingMatch(new Date()),
            {
              $or: [
                { ticket_name: { $type: 'string', $ne: '' } },
                {
                  ticket_names: {
                    $elemMatch: { $type: 'string', $ne: '' },
                  },
                },
              ],
            },
          ],
        },
      },
      {
        $project: {
          guests: 1,
          names: {
            $cond: [
              {
                $gt: [
                  {
                    $size: {
                      $filter: {
                        input: { $ifNull: ['$ticket_names', []] },
                        as: 'name',
                        cond: {
                          $and: [
                            { $eq: [{ $type: '$$name' }, 'string'] },
                            { $ne: ['$$name', ''] },
                          ],
                        },
                      },
                    },
                  },
                  0,
                ],
              },
              {
                $filter: {
                  input: { $ifNull: ['$ticket_names', []] },
                  as: 'name',
                  cond: {
                    $and: [
                      { $eq: [{ $type: '$$name' }, 'string'] },
                      { $ne: ['$$name', ''] },
                    ],
                  },
                },
              },
              {
                $cond: [
                  {
                    $and: [
                      { $eq: [{ $type: '$ticket_name' }, 'string'] },
                      { $ne: ['$ticket_name', ''] },
                    ],
                  },
                  ['$ticket_name'],
                  [],
                ],
              },
            ],
          },
        },
      },
      { $unwind: '$names' },
      {
        $group: {
          _id: { $toLower: '$names' },
          guests: { $sum: '$guests' },
        },
      },
    ]);
    return new Map(rows.map((row) => [row._id, row.guests]));
  }

  /** Requests don't hold spots, so the party may have filled up since. */
  private async assertPartyRoom(booking: PartyBooking) {
    const spotsLeft = await this.partySpotsLeft(booking.partyId, booking._id);
    if (spotsLeft !== undefined && booking.guests > spotsLeft) {
      throw new ConflictException(
        spotsLeft > 0
          ? `Only ${spotsText(spotsLeft)} left, not enough for this group of ${booking.guests}`
          : "The party is full, so this request can't be accepted",
      );
    }
    const names = this.bookingTicketNames(booking).filter((name) => name);
    if (!names.length) return;
    const party = await this.partyModel
      .findById(booking.partyId)
      .select('ticket_options')
      .lean()
      .exec();
    const sold = await this.soldByTicket(booking.partyId, booking._id);
    for (const name of names) {
      const option = (party?.ticket_options ?? []).find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
      if (!option) continue;
      const left =
        option.available - (sold.get(option.name.toLowerCase()) ?? 0);
      if (booking.guests <= left) continue;
      throw new ConflictException(
        left > 0
          ? `Only ${spotsText(left)} of ${option.name} left, not enough for this group of ${booking.guests}`
          : `${option.name} is sold out, so this request can't be accepted`,
      );
    }
  }

  private async declineWhatNoLongerFits(partyId: Types.ObjectId) {
    const spotsLeft = await this.partySpotsLeft(partyId);
    if (spotsLeft === undefined) return;
    const tooBig = await this.partyBookingModel
      .find({
        partyId,
        status: BookingStatus.PENDING,
        guests: { $gt: spotsLeft },
      })
      .select('_id')
      .lean()
      .exec();
    const alreadyDeclined = new Set(
      tooBig.map((request) => String(request._id)),
    );
    for (const request of tooBig) {
      await this.declineRequest('party', request._id, 'full');
    }

    const party = await this.partyModel
      .findById(partyId)
      .select('ticket_options')
      .lean()
      .exec();
    const options = party?.ticket_options ?? [];
    if (!options.length) return;
    const sold = await this.soldByTicket(partyId);
    const named = await this.partyBookingModel
      .find({
        partyId,
        status: BookingStatus.PENDING,
        $or: [
          { ticket_name: { $type: 'string', $ne: '' } },
          {
            ticket_names: {
              $elemMatch: { $type: 'string', $ne: '' },
            },
          },
        ],
      })
      .select('_id guests ticket_name ticket_names')
      .lean()
      .exec();
    for (const request of named) {
      if (alreadyDeclined.has(String(request._id))) continue;
      const names = this.bookingTicketNames(request).filter((name) => name);
      for (const name of names) {
        const option = options.find(
          (item) => item.name.toLowerCase() === name.toLowerCase(),
        );
        if (!option) continue;
        const left =
          option.available - (sold.get(option.name.toLowerCase()) ?? 0);
        if (request.guests > left) {
          await this.declineRequest('party', request._id, 'full');
          break;
        }
      }
    }
  }

  /** Host types a guest's code at the door. Each code works once. */
  async checkIn(hostId: string, rawCode: string) {
    const code = cleanCode(rawCode);
    const filter = { hostId: new Types.ObjectId(hostId), 'tickets.code': code };
    const party = await this.partyBookingModel
      .findOne(filter)
      .populate<{ guestId: Person }>('guestId', GUEST_FIELDS)
      .exec();
    const home = party
      ? null
      : await this.propertyBookingModel
          .findOne(filter)
          .populate<{ guestId: Person }>('guestId', GUEST_FIELDS)
          .exec();
    const booking = party ?? home;
    if (!booking) {
      throw new NotFoundException(
        "That code doesn't match anyone booked on your listings",
      );
    }
    if (booking.status === BookingStatus.PENDING) {
      throw new BadRequestException(
        "You haven't accepted this booking yet, so the code doesn't work",
      );
    }
    if (booking.status === BookingStatus.AWAITING_PAYMENT) {
      throw new BadRequestException(
        "Payment hasn't been completed for this booking yet, so the code doesn't work",
      );
    }
    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException(
        `This booking was ${booking.status}, so the code doesn't work anymore`,
      );
    }
    const now = new Date();
    if (party?.end_date && partyExpiry(party.end_date) <= now) {
      throw new BadRequestException('This party has already ended');
    }
    if (home && home.end_at <= now) {
      throw new BadRequestException('This booking has already ended');
    }

    const unused = {
      _id: booking._id,
      tickets: { $elemMatch: { code, checked_in_at: null } },
    };
    const checkIn = { $set: { 'tickets.$.checked_in_at': now } };
    const updated = party
      ? await this.partyBookingModel
          .findOneAndUpdate(unused, checkIn, { new: true })
          .lean()
          .exec()
      : await this.propertyBookingModel
          .findOneAndUpdate(unused, checkIn, { new: true })
          .lean()
          .exec();
    const ticket = (updated ?? booking).tickets.find(
      (item) => item.code === code,
    ) as Ticket;
    if (!updated) {
      throw new ConflictException(
        `Already checked in at ${clockAt(ticket.checked_in_at ?? now)} (${ticket.name})`,
      );
    }

    return {
      name: ticket.name,
      booked_by: bookerName(booking.guestId),
      kind: party ? 'party' : 'home',
      listing: booking.title,
      party: party ? booking.title : undefined,
      group: booking.guests,
      group_checked_in: updated.tickets.filter((item) => item.checked_in_at)
        .length,
      checked_in_at: now,
    };
  }

  /** Everyone coming to a party, for the host's door list. No codes. */
  async partyGuests(hostId: string, partyId: string) {
    if (!isValidObjectId(partyId))
      throw new NotFoundException('Party not found');
    const filter = {
      partyId: new Types.ObjectId(partyId),
      hostId: new Types.ObjectId(hostId),
      status: BookingStatus.CONFIRMED,
    };
    const [party, bookings] = await Promise.all([
      this.partyModel
        .findOne({ _id: filter.partyId, ownerId: filter.hostId })
        .select('title')
        .lean()
        .exec(),
      this.partyBookingModel
        .find(filter)
        .populate<{ guestId: Person }>('guestId', GUEST_FIELDS)
        .sort({ createdAt: 1 })
        .lean()
        .exec(),
    ]);
    if (!party && !bookings.length) {
      throw new NotFoundException('Party not found');
    }

    const guests = bookings.flatMap((booking) =>
      booking.tickets.map((ticket) => ({
        name: ticket.name,
        booked_by: bookerName(booking.guestId),
        booking_id: booking._id,
        checked_in_at: ticket.checked_in_at ?? null,
      })),
    );
    return {
      title: party?.title ?? bookings[0].title,
      spots: bookings.reduce((sum, booking) => sum + booking.guests, 0),
      checked_in: guests.filter((guest) => guest.checked_in_at).length,
      guests,
      // Booked before codes, the host checks these by name.
      without_codes: bookings
        .filter((booking) => !booking.tickets.length)
        .map((booking) => ({
          booked_by: bookerName(booking.guestId),
          spots: booking.guests,
        })),
    };
  }

  /** The group on one home booking, for the host to check in. No codes. */
  async homeGuests(hostId: string, bookingId: string) {
    const booking = isValidObjectId(bookingId)
      ? await this.propertyBookingModel
          .findOne({
            _id: new Types.ObjectId(bookingId),
            hostId: new Types.ObjectId(hostId),
          })
          .populate<{ guestId: Person }>('guestId', GUEST_FIELDS)
          .lean()
          .exec()
      : null;
    if (!booking) throw new NotFoundException('Booking not found');

    const bookedBy = bookerName(booking.guestId);
    const guests = booking.tickets.map((ticket) => ({
      name: ticket.name,
      booked_by: bookedBy,
      booking_id: booking._id,
      checked_in_at: ticket.checked_in_at ?? null,
    }));
    return {
      title: booking.title,
      status: booking.status,
      start_at: booking.start_at,
      end_at: booking.end_at,
      spots: booking.guests,
      checked_in: guests.filter((guest) => guest.checked_in_at).length,
      guests,
      without_codes: booking.tickets.length
        ? []
        : [{ booked_by: bookedBy, spots: booking.guests }],
    };
  }

  private async assertPropertyFree(
    propertyId: Types.ObjectId,
    startAt: Date,
    endAt: Date,
    leaveOut?: Types.ObjectId,
    chargeType?: string,
  ) {
    const window = bookingWindow(chargeType, startAt, endAt);
    const clash = await this.propertyBookingModel
      .findOne({
        propertyId,
        ...heldBookingMatch(new Date()),
        ...(leaveOut ? { _id: { $ne: leaveOut } } : {}),
        start_at: { $lt: window.to },
        end_at: { $gt: window.from },
      })
      .select('start_at end_at')
      .lean()
      .exec();
    if (clash) {
      const day = nigeriaDate(
        clash.start_at > window.from ? clash.start_at : window.from,
      );
      if (chargeType === PropertyChargeType.HOUR) {
        throw new ConflictException(
          `Someone already booked this place from ${clockAt(clash.start_at)} to ${clockAt(clash.end_at)} on ${readableDate(day)}. Pick different hours.`,
        );
      }
      throw new ConflictException(
        `Someone already booked this place on ${readableDate(day)}. Pick another day.`,
      );
    }
  }

  /** Guests and hosts can cancel before it starts. Only the host accepts or declines requests. */
  private assertStatusChange(
    booking: Booking | null,
    userId: string,
    status: BookingStatus,
    hasStarted: boolean,
  ): asserts booking is Booking {
    const isHost = booking?.hostId.toString() === userId.toString();
    const isGuest = booking?.guestId.toString() === userId.toString();
    if (!booking || (!isHost && !isGuest)) {
      throw new NotFoundException('Booking not found');
    }

    const canCancel =
      status === BookingStatus.CANCELLED &&
      ACTIVE_STATUSES.includes(booking.status) &&
      (booking.status === BookingStatus.AWAITING_PAYMENT || !hasStarted);
    const canAnswer =
      isHost &&
      booking.status === BookingStatus.PENDING &&
      (status === BookingStatus.CONFIRMED || status === BookingStatus.DECLINED);

    if (!canCancel && !canAnswer) {
      throw new BadRequestException(
        `This booking is ${booking.status}, it can't be changed to ${status}`,
      );
    }
  }
}
