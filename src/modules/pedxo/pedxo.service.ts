import {
  BadGatewayException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

export interface PedxoCheckoutItem {
  name: string;
  quantity: number;
}

export interface CreatePedxoCheckoutPayload {
  merchant_order_id: string;
  usd_amount_minor: number;
  description: string;
  items: PedxoCheckoutItem[];
  expires_at: string;
  success_url: string;
  cancel_url: string;
}

export interface PedxoCheckoutQuote {
  currency: string;
  rate: number;
  amount_minor: number;
}

export type PedxoCheckoutStatus =
  'pending' | 'paid' | 'expired' | 'cancelled' | 'refunded';

export interface PedxoCheckoutSession {
  id: string;
  merchant_slug?: string;
  merchant_order_id: string;
  usd_amount_minor: number;
  description: string;
  items: PedxoCheckoutItem[];
  quotes?: PedxoCheckoutQuote[];
  status: PedxoCheckoutStatus;
  expires_at: string;
  success_url: string;
  cancel_url: string;
  paid_currency?: string | null;
  paid_amount_minor?: number | null;
  payment_reference?: string | null;
  paid_at?: string | null;
  checkout_url: string;
}

export interface PedxoWebhookEvent {
  id: string;
  type: string;
  data: PedxoCheckoutSession;
}

@Injectable()
export class PedxoService {
  private readonly logger = new Logger(PedxoService.name);

  constructor(private readonly configService: ConfigService) {}

  private get apiUrl(): string {
    const raw =
      this.configService.get<string>('PEDXO_API_URL') ||
      'https://pedxo-pay-702a.onrender.com';
    return raw.replace(/\/+$/, '');
  }

  private get merchantKey(): string {
    return (
      this.configService.get<string>('PEDXO_MERCHANT_SECRET_KEY') ?? ''
    ).trim();
  }

  private get webhookSecret(): string {
    return (
      this.configService.get<string>('PEDXO_WEBHOOK_SECRET') ?? ''
    ).trim();
  }

  isConfigured(): boolean {
    return this.merchantKey.length > 0;
  }

  private requireMerchantKey(): string {
    const key = this.merchantKey;
    if (!key) {
      throw new ServiceUnavailableException(
        'Pedxo merchant key is not configured',
      );
    }
    return key;
  }

  async createCheckoutSession(
    payload: CreatePedxoCheckoutPayload,
  ): Promise<PedxoCheckoutSession> {
    const key = this.requireMerchantKey();
    const url = `${this.apiUrl}/sexyyo/merchant/checkout-sessions`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pedxo-Merchant-Key': key,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      this.logger.warn(
        `Pedxo createCheckoutSession failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Unable to reach Pedxo payment service',
      );
    }

    if (!response.ok) {
      const details = await this.readErrorMessage(response);
      this.logger.warn(
        `Pedxo createCheckoutSession returned ${response.status}: ${details}`,
      );
      throw new BadGatewayException(
        `Payment checkout creation failed (${response.status}): ${details}`,
      );
    }

    const session = (await response.json()) as PedxoCheckoutSession;
    if (!session?.id || !session?.checkout_url) {
      throw new BadGatewayException(
        'Pedxo returned an incomplete checkout session response',
      );
    }
    return session;
  }

  async getCheckoutSession(sessionId: string): Promise<PedxoCheckoutSession> {
    const key = this.requireMerchantKey();
    const url = `${this.apiUrl}/sexyyo/merchant/checkout-sessions/${encodeURIComponent(sessionId)}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Pedxo-Merchant-Key': key,
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (error) {
      this.logger.warn(
        `Pedxo getCheckoutSession(${sessionId}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Unable to reach Pedxo payment service',
      );
    }

    if (!response.ok) {
      const details = await this.readErrorMessage(response);
      this.logger.warn(
        `Pedxo getCheckoutSession(${sessionId}) returned ${response.status}: ${details}`,
      );
      throw new BadGatewayException(
        `Unable to fetch checkout session (${response.status}): ${details}`,
      );
    }

    return (await response.json()) as PedxoCheckoutSession;
  }

  async cancelCheckoutSession(
    sessionId: string,
  ): Promise<PedxoCheckoutSession | null> {
    const key = this.merchantKey;
    if (!key) return null;
    const url = `${this.apiUrl}/sexyyo/merchant/checkout-sessions/${encodeURIComponent(sessionId)}/cancel`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'X-Pedxo-Merchant-Key': key,
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        const details = await this.readErrorMessage(response);
        this.logger.warn(
          `Pedxo cancelCheckoutSession(${sessionId}) returned ${response.status}: ${details}`,
        );
        return null;
      }
      return (await response.json()) as PedxoCheckoutSession;
    } catch (error) {
      this.logger.warn(
        `Pedxo cancelCheckoutSession(${sessionId}) error: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  verifyWebhookSignature(
    rawBody: Buffer,
    signatureHeader?: string,
    maxAgeSeconds = 300,
  ): boolean {
    const secret = this.webhookSecret;
    if (
      !secret ||
      !signatureHeader ||
      !Buffer.isBuffer(rawBody) ||
      rawBody.length === 0
    ) {
      return false;
    }

    const parts = signatureHeader.split(',').map((part) => part.trim());
    let timestampStr: string | undefined;
    let sigHex: string | undefined;
    for (const part of parts) {
      if (part.startsWith('t=')) {
        timestampStr = part.slice(2);
      } else if (part.startsWith('v1=')) {
        sigHex = part.slice(3);
      }
    }

    if (!timestampStr || !sigHex || !/^\d+$/.test(timestampStr)) {
      return false;
    }
    const timestamp = Number(timestampStr);
    if (!Number.isSafeInteger(timestamp)) {
      return false;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestamp) > maxAgeSeconds) {
      return false;
    }

    if (!/^[0-9a-f]{64}$/i.test(sigHex)) {
      return false;
    }

    const expectedHex = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody.toString('utf8')}`)
      .digest('hex');

    const provided = Buffer.from(sigHex.toLowerCase(), 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    if (provided.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(provided, expected);
  }

  private async readErrorMessage(response: Response): Promise<string> {
    try {
      const text = await response.text();
      if (!text) return response.statusText || 'Unknown error';
      try {
        const parsed = JSON.parse(text) as { message?: string | string[] };
        if (Array.isArray(parsed.message)) {
          return parsed.message.join(', ');
        }
        if (typeof parsed.message === 'string' && parsed.message) {
          return parsed.message;
        }
      } catch {
        // Not JSON; fall back to plain text
      }
      return text.slice(0, 300);
    } catch {
      return response.statusText || 'Unknown error';
    }
  }
}
