import {
  BadGatewayException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import { PedxoService } from './pedxo.service';

describe('PedxoService', () => {
  const webhookSecret = 'whsec_test_secret_12345';
  const merchantKey = 'mk_test_secret_key_abcdefghijklmnopqrstuvwxyz';
  const apiUrl = 'http://localhost:3000';

  const makeConfig = (overrides: Record<string, string | undefined> = {}) => {
    const values: Record<string, string | undefined> = {
      PEDXO_API_URL: apiUrl,
      PEDXO_MERCHANT_SECRET_KEY: merchantKey,
      PEDXO_WEBHOOK_SECRET: webhookSecret,
      ...overrides,
    };
    return {
      get: jest.fn((key: string) => values[key]),
    } as unknown as ConfigService;
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('verifyWebhookSignature', () => {
    const sign = (body: Buffer, secret: string, timestamp: number) => {
      const digest = createHmac('sha256', secret)
        .update(`${timestamp}.${body.toString('utf8')}`)
        .digest('hex');
      return `t=${timestamp},v1=${digest}`;
    };

    it('accepts a valid recent HMAC-SHA256 signature', () => {
      const service = new PedxoService(makeConfig());
      const rawBody = Buffer.from(
        JSON.stringify({ id: 'evt_1', type: 'checkout.paid' }),
      );
      const nowSec = Math.floor(Date.now() / 1000);
      const sig = sign(rawBody, webhookSecret, nowSec);

      expect(service.verifyWebhookSignature(rawBody, sig)).toBe(true);
    });

    it('rejects a tampered body', () => {
      const service = new PedxoService(makeConfig());
      const original = Buffer.from(
        JSON.stringify({ id: 'evt_1', amount: 100 }),
      );
      const tampered = Buffer.from(
        JSON.stringify({ id: 'evt_1', amount: 999 }),
      );
      const sig = sign(original, webhookSecret, Math.floor(Date.now() / 1000));

      expect(service.verifyWebhookSignature(tampered, sig)).toBe(false);
    });

    it('rejects signatures from a wrong secret or missing secret', () => {
      const service = new PedxoService(makeConfig());
      const rawBody = Buffer.from('{"id":"evt_1"}');
      const sig = sign(rawBody, 'wrong_secret', Math.floor(Date.now() / 1000));
      expect(service.verifyWebhookSignature(rawBody, sig)).toBe(false);

      const unconfigured = new PedxoService(
        makeConfig({ PEDXO_WEBHOOK_SECRET: '' }),
      );
      const validSig = sign(
        rawBody,
        webhookSecret,
        Math.floor(Date.now() / 1000),
      );
      expect(unconfigured.verifyWebhookSignature(rawBody, validSig)).toBe(
        false,
      );
    });

    it('rejects stale, future, missing, or malformed signatures', () => {
      const service = new PedxoService(makeConfig());
      const rawBody = Buffer.from('{"id":"evt_1"}');
      const nowSec = Math.floor(Date.now() / 1000);

      expect(
        service.verifyWebhookSignature(
          rawBody,
          sign(rawBody, webhookSecret, nowSec - 301),
        ),
      ).toBe(false);
      expect(
        service.verifyWebhookSignature(
          rawBody,
          sign(rawBody, webhookSecret, nowSec + 301),
        ),
      ).toBe(false);
      expect(service.verifyWebhookSignature(rawBody, undefined)).toBe(false);
      expect(service.verifyWebhookSignature(rawBody, 't=abc,v1=1234')).toBe(
        false,
      );
      expect(service.verifyWebhookSignature(Buffer.alloc(0), 't=1,v1=00')).toBe(
        false,
      );
    });
  });

  describe('HTTP client methods', () => {
    it('creates a checkout session with X-Pedxo-Merchant-Key', async () => {
      const service = new PedxoService(makeConfig());
      const mockSession = {
        id: 'sess_123',
        merchant_order_id: 'party_1_1',
        usd_amount_minor: 5000,
        description: 'Summer Party',
        items: [{ name: 'Summer Party', quantity: 2 }],
        status: 'pending',
        expires_at: '2026-12-07T12:00:00.000Z',
        success_url: 'http://localhost:5173/pay/return?result=success',
        cancel_url: 'http://localhost:5173/pay/return?result=cancelled',
        checkout_url: 'http://localhost:5174/checkout?session=sess_123',
      };
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(mockSession), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await service.createCheckoutSession({
        merchant_order_id: 'party_1_1',
        usd_amount_minor: 5000,
        description: 'Summer Party',
        items: [{ name: 'Summer Party', quantity: 2 }],
        expires_at: '2026-12-07T12:00:00.000Z',
        success_url: 'http://localhost:5173/pay/return?result=success',
        cancel_url: 'http://localhost:5173/pay/return?result=cancelled',
      });

      expect(result).toEqual(mockSession);
      expect(fetchSpy).toHaveBeenCalledWith(
        `${apiUrl}/sexyyo/merchant/checkout-sessions`,
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Pedxo-Merchant-Key': merchantKey,
          },
        }),
      );
    });

    it('throws ServiceUnavailableException when merchant key is missing', async () => {
      const service = new PedxoService(
        makeConfig({ PEDXO_MERCHANT_SECRET_KEY: '' }),
      );
      await expect(service.getCheckoutSession('sess_1')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('throws BadGatewayException on non-2xx response from Pedxo', async () => {
      const service = new PedxoService(makeConfig());
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ message: 'Invalid return URL' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(
        service.createCheckoutSession({
          merchant_order_id: 'party_1_1',
          usd_amount_minor: 5000,
          description: 'Test',
          items: [{ name: 'Test', quantity: 1 }],
          expires_at: '2026-12-07T12:00:00.000Z',
          success_url: 'http://bad/s',
          cancel_url: 'http://bad/c',
        }),
      ).rejects.toThrow(BadGatewayException);
    });

    it('throws ServiceUnavailableException when fetch rejects', async () => {
      const service = new PedxoService(makeConfig());
      jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(service.getCheckoutSession('sess_1')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('cancelCheckoutSession is best-effort and returns null on error', async () => {
      const service = new PedxoService(makeConfig());
      jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('network error'));

      await expect(service.cancelCheckoutSession('sess_1')).resolves.toBeNull();
    });

    it('verifyRecipientCredentials posts email/password and throws UnauthorizedException on 401', async () => {
      const service = new PedxoService(makeConfig());
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              verified: true,
              email: 'host@pedxo.com',
              name: 'Host User',
            }),
        } as Response)
        .mockResolvedValueOnce({
          ok: false,
          status: 401,
          text: async () =>
            JSON.stringify({
              message: 'Invalid Pedxo Pay email or password.',
            }),
        } as Response);

      await expect(
        service.verifyRecipientCredentials('Host@Pedxo.com', 'Secret!123'),
      ).resolves.toEqual({
        verified: true,
        email: 'host@pedxo.com',
        name: 'Host User',
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        `${apiUrl}/sexyyo/merchant/checkout-sessions/verify-recipient`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            email: 'host@pedxo.com',
            password: 'Secret!123',
          }),
        }),
      );

      await expect(
        service.verifyRecipientCredentials('host@pedxo.com', 'WrongPass'),
      ).rejects.toThrow(UnauthorizedException);
    });
  });
});
