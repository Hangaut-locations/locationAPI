import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PedxoPay,
  PedxoPayError,
  verifyPedxoWebhookSignature,
} from 'pedxo-pay';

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
  merchant_note?: string;
  split?: {
    recipient_email: string;
    platform_fee_bps?: number;
    settlement_hold_days?: number;
  };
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

  private createClient(timeoutMs: number): PedxoPay {
    const key = this.requireMerchantKey();
    return new PedxoPay({
      merchantKey: key,
      webhookSecret: this.webhookSecret,
      baseUrl: this.apiUrl,
      timeoutMs,
    });
  }

  private handleSdkError(action: string, error: unknown): never {
    if (error instanceof PedxoPayError) {
      if (
        error.statusCode === 503 &&
        error.message.startsWith('Unable to reach')
      ) {
        this.logger.warn(`Pedxo ${action} failed: ${error.message}`);
        throw new ServiceUnavailableException(
          'Unable to reach Pedxo payment service',
        );
      }
      const status = error.statusCode ?? 502;
      this.logger.warn(`Pedxo ${action} returned ${status}: ${error.message}`);
      throw new BadGatewayException(
        `${action} failed (${status}): ${error.message}`,
      );
    }
    this.logger.warn(
      `Pedxo ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new ServiceUnavailableException(
      'Unable to reach Pedxo payment service',
    );
  }

  async createCheckoutSession(
    payload: CreatePedxoCheckoutPayload,
  ): Promise<PedxoCheckoutSession> {
    const client = this.createClient(90_000);
    let session: PedxoCheckoutSession;
    try {
      session = (await client.checkout.createSession(
        payload as any,
      )) as PedxoCheckoutSession;
    } catch (error) {
      this.handleSdkError('Payment checkout creation', error);
    }

    if (!session?.id || !session?.checkout_url) {
      throw new BadGatewayException(
        'Pedxo returned an incomplete checkout session response',
      );
    }
    return session;
  }

  async getCheckoutSession(sessionId: string): Promise<PedxoCheckoutSession> {
    const client = this.createClient(45_000);
    try {
      return (await client.checkout.getSession(
        sessionId,
      )) as PedxoCheckoutSession;
    } catch (error) {
      this.handleSdkError('Unable to fetch checkout session', error);
    }
  }

  async cancelCheckoutSession(
    sessionId: string,
  ): Promise<PedxoCheckoutSession | null> {
    const key = this.merchantKey;
    if (!key) return null;
    const client = new PedxoPay({
      merchantKey: key,
      webhookSecret: this.webhookSecret,
      baseUrl: this.apiUrl,
      timeoutMs: 30_000,
    });
    try {
      return (await client.checkout.cancelSession(
        sessionId,
      )) as PedxoCheckoutSession;
    } catch (error) {
      this.logger.warn(
        `Pedxo cancelCheckoutSession(${sessionId}) error: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async verifyRecipientEmail(
    email: string,
  ): Promise<{ verified: boolean; email: string; name: string }> {
    const key = this.requireMerchantKey();
    const url = `${this.apiUrl}/sexyyo/merchant/checkout-sessions/verify-recipient?email=${encodeURIComponent(email.trim().toLowerCase())}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Pedxo-Merchant-Key': key,
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      this.handleSdkError('Verify Pedxo recipient', error);
    }
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as any) : {};
    if (!response.ok) {
      const msg = Array.isArray(parsed?.message)
        ? parsed.message[0]
        : parsed?.message || `Pedxo recipient lookup failed (${response.status})`;
      throw new BadGatewayException(msg);
    }
    return parsed as { verified: boolean; email: string; name: string };
  }

  async verifyRecipientCredentials(
    email: string,
    password: string,
  ): Promise<{ verified: boolean; email: string; name: string }> {
    const key = this.requireMerchantKey();
    const url = `${this.apiUrl}/sexyyo/merchant/checkout-sessions/verify-recipient`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pedxo-Merchant-Key': key,
        },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          password,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      this.handleSdkError('Verify Pedxo recipient credentials', error);
    }
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as any) : {};
    if (!response.ok) {
      const msg = Array.isArray(parsed?.message)
        ? parsed.message[0]
        : parsed?.message || `Pedxo credential verification failed (${response.status})`;
      if (response.status === 401) {
        throw new UnauthorizedException(msg);
      }
      if (response.status === 400 || response.status === 403 || response.status === 404) {
        throw new BadRequestException(msg);
      }
      throw new BadGatewayException(msg);
    }
    return parsed as { verified: boolean; email: string; name: string };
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
    return verifyPedxoWebhookSignature(
      rawBody,
      signatureHeader,
      secret,
      maxAgeSeconds,
    );
  }
}
