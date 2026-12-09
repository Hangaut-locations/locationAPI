import {
  BadRequestException,
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { PedxoService } from '../pedxo/pedxo.service';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';
import { BookingStatus } from './schemas/booking-status';

describe('BookingsController (HTTP + rawBody + ValidationPipe)', () => {
  let app: INestApplication;
  const webhookSecret = 'whsec_controller_test_secret';
  const mockBookingsService = {
    handlePedxoWebhook: jest.fn().mockResolvedValue(undefined),
    bookParty: jest.fn(),
    bookProperty: jest.fn(),
    getPaymentStatus: jest.fn(),
    retryCheckout: jest.fn(),
    trips: jest.fn(),
    reservations: jest.fn(),
    checkIn: jest.fn(),
    homeGuests: jest.fn(),
    partyGuests: jest.fn(),
    takenTimes: jest.fn(),
    updatePartyBookingStatus: jest.fn(),
    updatePropertyBookingStatus: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BookingsController],
      providers: [
        PedxoService,
        { provide: BookingsService, useValue: mockBookingsService },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'PEDXO_WEBHOOK_SECRET' ? webhookSecret : undefined,
          },
        },
      ],
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context
            .switchToHttp()
            .getRequest<{ user?: { _id: string } }>();
          req.user = { _id: '6650f1c2a1b2c3d4e5f60718' };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        exceptionFactory: (errors) =>
          new BadRequestException({
            message: 'Validation failed',
            data: errors.map((error) => ({
              field: error.property,
              messages: Object.values(error.constraints ?? {}),
            })),
          }),
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const httpServer = () => app.getHttpServer() as App;

  const signPayload = (
    payload: object,
    timestamp = Math.floor(Date.now() / 1000),
  ) => {
    const body = JSON.stringify(payload);
    const digest = createHmac('sha256', webhookSecret)
      .update(`${timestamp}.${body}`)
      .digest('hex');
    return { body, header: `t=${timestamp},v1=${digest}` };
  };

  it('POST /bookings/pedxo/webhook accepts valid signed CheckoutEvent with extra non-whitelisted fields', async () => {
    const event = {
      id: 'evt_123',
      type: 'checkout.paid',
      data: {
        id: 'sess_123',
        merchant_slug: 'hangaut',
        merchant_order_id: 'party_6650f1c2a1b2c3d4e5f60718_1',
        usd_amount_minor: 5000,
        description: 'Party ticket',
        items: [{ name: 'Party ticket', quantity: 2 }],
        quotes: [{ currency: 'USD', rate: 1, amount_minor: 5000 }],
        status: 'paid',
        expires_at: '2026-12-07T12:00:00.000Z',
        success_url: 'http://localhost:5173/pay/return?result=success',
        cancel_url: 'http://localhost:5173/pay/return?result=cancelled',
        paid_currency: 'USD',
        paid_amount_minor: 5000,
        payment_reference: 'REF-123',
        paid_at: '2026-12-07T11:50:00.000Z',
        checkout_url: 'http://localhost:5174/checkout?session=sess_123',
      },
    };
    const { body, header } = signPayload(event);

    await request(httpServer())
      .post('/bookings/pedxo/webhook')
      .set('Content-Type', 'application/json')
      .set('Pedxo-Signature', header)
      .send(body)
      .expect(200)
      .expect({ received: true });

    expect(mockBookingsService.handlePedxoWebhook).toHaveBeenCalledWith(event);
  });

  it('POST /bookings/pedxo/webhook rejects missing, invalid, or stale signatures with 401', async () => {
    const event = {
      id: 'evt_1',
      type: 'checkout.paid',
      data: { id: 'sess_1' },
    };

    await request(httpServer())
      .post('/bookings/pedxo/webhook')
      .send(event)
      .expect(401);

    await request(httpServer())
      .post('/bookings/pedxo/webhook')
      .set('Pedxo-Signature', 't=123,v1=deadbeef')
      .send(event)
      .expect(401);

    const stale = signPayload(event, Math.floor(Date.now() / 1000) - 600);
    await request(httpServer())
      .post('/bookings/pedxo/webhook')
      .set('Content-Type', 'application/json')
      .set('Pedxo-Signature', stale.header)
      .send(stale.body)
      .expect(401);

    expect(mockBookingsService.handlePedxoWebhook).not.toHaveBeenCalled();
  });

  it('POST /bookings/parties returns checkout metadata from service', async () => {
    const payload = {
      _id: '6650f1c2a1b2c3d4e5f60999',
      status: BookingStatus.AWAITING_PAYMENT,
      checkout_url: 'http://localhost:5174/checkout?session=sess_1',
      checkout_session_id: 'sess_1',
      hold_expires_at: '2026-12-07T12:15:00.000Z',
    };
    mockBookingsService.bookParty.mockResolvedValueOnce(payload);

    await request(httpServer())
      .post('/bookings/parties')
      .send({ partyId: '6650f1c2a1b2c3d4e5f60719', guests: 2 })
      .expect(201)
      .expect(payload);
  });

  it('GET /bookings/:kind/:id/payment-status and POST /bookings/:kind/:id/checkout delegate with authenticated user', async () => {
    const statusBody = {
      booking: { _id: 'b1', status: BookingStatus.CONFIRMED },
      status: BookingStatus.CONFIRMED,
      checkout_status: 'paid',
      checkout_url: 'http://localhost:5174/checkout?session=sess_1',
      hold_expires_at: null,
    };
    mockBookingsService.getPaymentStatus.mockResolvedValueOnce(statusBody);

    await request(httpServer())
      .get('/bookings/party/6650f1c2a1b2c3d4e5f60999/payment-status')
      .expect(200)
      .expect(statusBody);

    expect(mockBookingsService.getPaymentStatus).toHaveBeenCalledWith(
      '6650f1c2a1b2c3d4e5f60718',
      'party',
      '6650f1c2a1b2c3d4e5f60999',
    );

    const retryBody = {
      booking: { _id: 'b1', status: BookingStatus.AWAITING_PAYMENT },
      checkout_url: 'http://localhost:5174/checkout?session=sess_2',
      checkout_session_id: 'sess_2',
      hold_expires_at: '2026-12-07T12:30:00.000Z',
    };
    mockBookingsService.retryCheckout.mockResolvedValueOnce(retryBody);

    await request(httpServer())
      .post('/bookings/party/6650f1c2a1b2c3d4e5f60999/checkout')
      .expect(201)
      .expect(retryBody);

    expect(mockBookingsService.retryCheckout).toHaveBeenCalledWith(
      '6650f1c2a1b2c3d4e5f60718',
      'party',
      '6650f1c2a1b2c3d4e5f60999',
    );
  });

  it('POST /bookings/parties and POST /bookings/properties reject guests > 10000 with 400 Validation failed', async () => {
    const partyRes = await request(httpServer())
      .post('/bookings/parties')
      .send({ partyId: '6650f1c2a1b2c3d4e5f60719', guests: 10001 })
      .expect(400);

    expect(partyRes.body).toEqual(
      expect.objectContaining({
        message: 'Validation failed',
        data: expect.arrayContaining([
          expect.objectContaining({ field: 'guests' }),
        ]) as unknown,
      }),
    );
    expect(mockBookingsService.bookParty).not.toHaveBeenCalled();

    const propertyRes = await request(httpServer())
      .post('/bookings/properties')
      .send({
        propertyId: '6650f1c2a1b2c3d4e5f60719',
        date: '2026-12-20',
        start_time: '14:00',
        hours: 2,
        guests: 10001,
      })
      .expect(400);

    expect(propertyRes.body).toEqual(
      expect.objectContaining({
        message: 'Validation failed',
        data: expect.arrayContaining([
          expect.objectContaining({ field: 'guests' }),
        ]) as unknown,
      }),
    );
    expect(mockBookingsService.bookProperty).not.toHaveBeenCalled();
  });
});
