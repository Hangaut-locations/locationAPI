export enum BookingStatus {
  PENDING = 'pending',
  AWAITING_PAYMENT = 'awaiting_payment',
  CONFIRMED = 'confirmed',
  DECLINED = 'declined',
  CANCELLED = 'cancelled',
  EXPIRED = 'expired',
  PAYMENT_FAILED = 'payment_failed',
}

/** Bookings that are active (confirmed, awaiting host approval, or awaiting payment). */
export const ACTIVE_STATUSES = [
  BookingStatus.PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.AWAITING_PAYMENT,
];

/** Filter matching bookings that currently hold spots or dates (confirmed or unexpired awaiting_payment). */
export const heldBookingMatch = (now = new Date()) => ({
  $or: [
    { status: BookingStatus.CONFIRMED },
    {
      status: BookingStatus.AWAITING_PAYMENT,
      hold_expires_at: { $gt: now },
    },
  ],
});
