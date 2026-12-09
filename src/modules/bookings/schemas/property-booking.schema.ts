import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { BookingStatus } from './booking-status';
import { Ticket, ticketCodeIndex, TicketSchema } from './ticket.schema';

@Schema({ timestamps: true, collection: 'property_bookings' })
export class PropertyBooking extends Document {
  @Prop({ type: Types.ObjectId, ref: 'Property', required: true })
  propertyId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  guestId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  hostId!: Types.ObjectId;

  @Prop({ required: true, min: 1 })
  guests!: number;

  @Prop({ required: true, type: Date })
  start_at!: Date;

  @Prop({ required: true, type: Date })
  end_at!: Date;

  @Prop({ required: true, min: 1 })
  hours!: number;

  // Nights from check-in until the morning of check-out. Per-day places charge this.
  @Prop({ required: false, min: 1 })
  days?: number;

  @Prop({ required: true, min: 0 })
  total!: number;

  @Prop({
    type: String,
    default: BookingStatus.PENDING,
    enum: Object.values(BookingStatus),
  })
  status!: BookingStatus;

  @Prop({ required: false, trim: true })
  note?: string;

  // Requests the host hasn't answered by then get declined.
  @Prop({ type: Date })
  respond_by?: Date;

  // Bookings from before codes have none.
  @Prop({ type: [TicketSchema], default: [] })
  tickets!: Ticket[];

  // Copy of the property when it was booked, so old trips still show if the listing changes.
  @Prop({ trim: true })
  title!: string;

  @Prop()
  image?: string;

  @Prop({ trim: true })
  location?: string;

  @Prop({ trim: true })
  rules?: string;

  @Prop()
  charge_type?: string;

  @Prop({ min: 0 })
  price?: number;

  @Prop({ required: false })
  checkout_session_id?: string;

  @Prop({ required: false })
  checkout_url?: string;

  @Prop({ required: false })
  payment_status?: string;

  @Prop({ required: false, default: 0, min: 0 })
  checkout_attempt?: number;

  @Prop({ required: false })
  merchant_order_id?: string;

  @Prop({ type: Date, required: false })
  hold_expires_at?: Date;

  @Prop({ required: false, min: 0 })
  usd_amount_minor?: number;

  @Prop({ type: Date, required: false })
  paid_at?: Date;

  @Prop({ required: false })
  paid_currency?: string;

  @Prop({ required: false, min: 0 })
  paid_amount_minor?: number;

  @Prop({ required: false })
  payment_reference?: string;

  @Prop({ required: false })
  last_payment_error?: string;

  createdAt!: Date;
  updatedAt!: Date;
}

export const PropertyBookingSchema =
  SchemaFactory.createForClass(PropertyBooking);

PropertyBookingSchema.index({ propertyId: 1, start_at: 1 });
PropertyBookingSchema.index(ticketCodeIndex.fields, ticketCodeIndex.options);
PropertyBookingSchema.index({ status: 1, hold_expires_at: 1 });
PropertyBookingSchema.index({ checkout_session_id: 1 }, { sparse: true });
