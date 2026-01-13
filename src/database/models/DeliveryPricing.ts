import mongoose, { Document, Schema } from 'mongoose';

export interface IWeightTier {
  minKg: number;
  maxKg: number;
  fee: number;
}

export interface IWeightSurcharge {
  minKg: number;
  maxKg: number;
  addFee: number;
}

export interface IDeliveryPricing extends Document {
  stateCode: string;
  stateName: string;
  zone: string;
  pricingType: 'distance' | 'flat' | 'weight_tier';
  baseFee: number;
  perKmRate?: number;
  minFee: number;
  maxFee?: number;
  maxDistanceKm?: number;
  maxWeightKg?: number;
  weightTiers?: IWeightTier[];
  weightSurcharges?: IWeightSurcharge[];
  aliases?: string[];
  searchKeys: string[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const weightTierSchema = new Schema<IWeightTier>({
  minKg: { type: Number, required: true, min: 0 },
  maxKg: { type: Number, required: true, min: 0 },
  fee: { type: Number, required: true, min: 0 },
}, { _id: false });

const weightSurchargeSchema = new Schema<IWeightSurcharge>({
  minKg: { type: Number, required: true, min: 0 },
  maxKg: { type: Number, required: true, min: 0 },
  addFee: { type: Number, required: true, min: 0 },
}, { _id: false });

const deliveryPricingSchema = new Schema<IDeliveryPricing>({
  stateCode: { type: String, required: true, uppercase: true, trim: true, unique: true },
  stateName: { type: String, required: true, trim: true },
  zone: { type: String, required: true, trim: true },
  pricingType: { type: String, required: true, enum: ['distance', 'flat', 'weight_tier'] },
  baseFee: { type: Number, required: true, min: 0 },
  perKmRate: { type: Number, min: 0 },
  minFee: { type: Number, required: true, min: 0 },
  maxFee: { type: Number, min: 0 },
  maxDistanceKm: { type: Number, min: 0 },
  maxWeightKg: { type: Number, min: 0 },
  weightTiers: { type: [weightTierSchema], default: undefined },
  weightSurcharges: { type: [weightSurchargeSchema], default: undefined },
  aliases: { type: [String], default: undefined },
  searchKeys: { type: [String], required: true, index: true },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

const normalizeKey = (value: string) => value.trim().toLowerCase();

deliveryPricingSchema.pre('validate', function (next) {
  if (this.pricingType === 'distance' && !Number.isFinite(this.perKmRate)) {
    this.invalidate('perKmRate', 'perKmRate is required for distance pricing');
  }

  const keys = new Set<string>();
  if (this.stateName) keys.add(normalizeKey(this.stateName));
  if (this.stateCode) keys.add(normalizeKey(this.stateCode));
  if (this.aliases && this.aliases.length > 0) {
    this.aliases.forEach((alias) => {
      if (alias) keys.add(normalizeKey(alias));
    });
  }

  this.searchKeys = Array.from(keys);
  next();
});

deliveryPricingSchema.index({ stateCode: 1 });
deliveryPricingSchema.index({ isActive: 1, zone: 1 });

export default mongoose.model<IDeliveryPricing>('DeliveryPricing', deliveryPricingSchema);
