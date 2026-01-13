import mongoose, { Document, Schema } from 'mongoose';

export interface IStoreLocation extends Document {
  name: string;
  address: string;
  stateCode: string;
  city: string;
  coordinates: {
    lat: number;
    lng: number;
  };
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const storeLocationSchema = new Schema<IStoreLocation>({
  name: { type: String, required: true, trim: true },
  address: { type: String, required: true, trim: true },
  stateCode: { type: String, required: true, uppercase: true, trim: true },
  city: { type: String, required: true, trim: true },
  coordinates: {
    lat: { type: Number, required: true, min: -90, max: 90 },
    lng: { type: Number, required: true, min: -180, max: 180 },
  },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

storeLocationSchema.index({ isActive: 1 });
storeLocationSchema.index({ stateCode: 1 });

export default mongoose.model<IStoreLocation>('StoreLocation', storeLocationSchema);
