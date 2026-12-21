import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

@Schema({
  timestamps: true,
})
export class User extends Document {
  @Prop({ required: true, unique: true })
  email!: string;

  @Prop({ required: true })
  firstName!: string;

  @Prop({ required: true })
  lastName!: string;

  @Prop({ required: true })
  password!: string;

  @Prop()
  address?: string;

  @Prop()
  phone?: string;

  @Prop({ required: true })
  country!: string;

  @Prop({ required: true })
  state!: string;

  @Prop({ required: true })
  city!: string;

  @Prop({ default: '' })
  bio!: string;

  /** Shown instead of the name letters. Empty means keep the letters. */
  @Prop()
  photo?: string;

  @Prop()
  photoId?: string;

  /** Missing on accounts made before codes were sent, they confirm on their next login. */
  @Prop()
  emailVerified?: boolean;

  @Prop({ trim: true, lowercase: true })
  pedxoWalletEmail?: string;

  @Prop({ enum: ['weekly', 'monthly'], default: 'weekly' })
  payoutSchedule?: 'weekly' | 'monthly';

  @Prop({ default: Date.now })
  createdAt!: Date;

  @Prop({ default: Date.now })
  updatedAt!: Date;
}

export const UserSchema = SchemaFactory.createForClass(User);
