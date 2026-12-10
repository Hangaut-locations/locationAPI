import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { requiredUnlessDraft } from '../../listings/draft';
import { ListingVideo, ListingVideoSchema } from '../../listings/video';
import { Visibility } from '../../listings/visibility';

export enum ChargeType {
  PERSON = 'person',
  HOUR = 'hour',
  DAY = 'day',
}
// "entire" | "room" | "shared"

export enum SpaceType {
  ENTIRE = 'entire',
  ROOM = 'room',
  SHARED = 'shared',
}

export enum StatusType {
  DRAFT = 'draft',
  PUBLISHED = 'published',
}

export enum PropertyType {
  BeachFront = 'Beach front',
  RoofTops = 'Roof tops',
  Homes = 'Homes',
  Mansions = 'Mansions',
  Studio = 'Studio',
  Castles = 'Castles',
  HouseBoat = 'House boat',
  Cabin = 'Cabin',
  TreeHouse = 'Tree house',
  AmazingViews = 'Amazing views',
  Frames = 'Frames',
  Houseboat = 'Houseboat',
  Omg = 'OMG',
  Islands = 'Islands',
}

@Schema({ timestamps: true })
export class Property extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  ownerId!: Types.ObjectId;

  @Prop({ required: requiredUnlessDraft, trim: true })
  title!: string;

  @Prop({ required: false, default: false })
  isFavorite!: boolean;

  @Prop({ required: false, trim: true })
  description!: string;

  @Prop({ type: [String], default: [] })
  amenities!: string[];

  @Prop({ required: false, trim: true })
  location!: string;

  @Prop({ default: 'published', enum: Object.values(StatusType) })
  status!: StatusType;

  @Prop({
    type: String,
    default: Visibility.PUBLIC,
    enum: Object.values(Visibility),
  })
  visibility!: Visibility;

  /** Only sent to the owner, so they can share the private link. */
  @Prop({ select: false })
  private_key?: string;

  @Prop({ default: 'entire', enum: Object.values(SpaceType) })
  space_type!: SpaceType;

  @Prop({ type: [String], default: [] })
  images!: string[];

  @Prop({ type: ListingVideoSchema, default: null })
  video?: ListingVideo | null;

  @Prop({ default: 'person', enum: Object.values(ChargeType) })
  charge_type!: ChargeType;

  // @Prop({ required: false, enum: Object.values(PropertyType) })
  @Prop({ required: false })
  property_type!: string;

  @Prop({ required: false, trim: true })
  property_rules!: string;

  @Prop({ required: false, default: 'auto' })
  booking_type!: string;

  @Prop({ required: false, default: 'auto' })
  booking_setting!: string;

  @Prop({ required: false, min: 0 })
  price!: number;

  @Prop({ required: false, min: 1 })
  guest_capacity!: number;

  @Prop({ required: false, min: 0 })
  beds!: number;

  @Prop({ required: false, min: 0 })
  bedrooms!: number;

  @Prop({ required: false, min: 0 })
  bathrooms!: number;

  // days the host isn't taking bookings, Nigeria dates like 2026-12-24
  @Prop({ type: [String], default: [] })
  blocked_dates!: string[];

  @Prop({ required: false, type: Date, index: true })
  published_at?: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const PropertySchema = SchemaFactory.createForClass(Property);
