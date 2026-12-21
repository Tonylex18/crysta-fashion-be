import { prisma } from "../../utils/prisma";

export class ShippingConfigError extends Error {
  code = "SHIPPING_NOT_CONFIGURED";
  constructor(message: string) {
    super(message);
    this.name = "ShippingConfigError";
  }
}

const normalizeState = (state: string) => state.trim().toUpperCase();

export const ensureShippingSettings = async () => {
  const existing = await prisma.shippingSettings.findFirst();
  if (!existing) {
    await prisma.shippingSettings.create({ data: {} });
  }
};

export const getShippingSettings = async () => {
  return prisma.shippingSettings.findFirst();
};

export const updateShippingSettings = async (payload: {
  buffer_percentage: number;
  default_fee: number;
  minimum_fee: number;
}) => {
  const existing = await prisma.shippingSettings.findFirst();
  const data = {
    bufferPercentage: payload.buffer_percentage,
    defaultFeeKobo: payload.default_fee,
    minimumFeeKobo: payload.minimum_fee,
  };

  if (existing) {
    return prisma.shippingSettings.update({
      where: { id: existing.id },
      data,
    });
  }

  return prisma.shippingSettings.create({ data });
};

export const listShippingRates = async () => {
  return prisma.shippingRate.findMany({ orderBy: { state: "asc" } });
};

export const upsertShippingRate = async (payload: {
  state: string;
  base_fee: number;
  is_active?: boolean;
}) => {
  const state = normalizeState(payload.state);
  const existing = await prisma.shippingRate.findUnique({ where: { state } });
  if (existing) {
    return prisma.shippingRate.update({
      where: { id: existing.id },
      data: {
        baseFeeKobo: payload.base_fee,
        isActive: payload.is_active ?? existing.isActive,
      },
    });
  }
  return prisma.shippingRate.create({
    data: {
      state,
      baseFeeKobo: payload.base_fee,
      isActive: payload.is_active ?? true,
    },
  });
};

export const deleteShippingRate = async (id: string) => {
  return prisma.shippingRate.delete({ where: { id } });
};

type ValidatedSettings = {
  id: string;
  bufferPercentage: number;
  defaultFeeKobo: number;
  minimumFeeKobo: number;
};

const getValidatedSettings = async (): Promise<ValidatedSettings> => {
  const settings = await prisma.shippingSettings.findFirst();
  if (!settings) {
    throw new ShippingConfigError("Shipping settings not configured");
  }
  if (
    settings.bufferPercentage === null ||
    settings.bufferPercentage === undefined ||
    settings.defaultFeeKobo === null ||
    settings.defaultFeeKobo === undefined ||
    settings.minimumFeeKobo === null ||
    settings.minimumFeeKobo === undefined
  ) {
    throw new ShippingConfigError("Shipping settings not configured");
  }
  return {
    id: settings.id,
    bufferPercentage: settings.bufferPercentage,
    defaultFeeKobo: settings.defaultFeeKobo,
    minimumFeeKobo: settings.minimumFeeKobo,
  };
};

export const getShippingFeeByState = async (state: string) => {
  const settings = await getValidatedSettings();
  const normalized = normalizeState(state);
  const rate = await prisma.shippingRate.findUnique({ where: { state: normalized } });
  const activeRate = rate && rate.isActive ? rate : null;

  const base = activeRate?.baseFeeKobo ?? settings.defaultFeeKobo;
  if (base === null || base === undefined) {
    throw new ShippingConfigError("No base shipping fee configured");
  }

  const buffer = base * (settings.bufferPercentage / 100);
  let finalFee = base + buffer;

  if (settings.minimumFeeKobo !== null && settings.minimumFeeKobo !== undefined && finalFee < settings.minimumFeeKobo) {
    finalFee = settings.minimumFeeKobo;
  }

  return Math.round(finalFee);
};

/**
 * Pickup delivery fee for a state: its active rate plus the buffer, never below the minimum.
 * Unlike getShippingFeeByState there is no default fee: a state without an active rate has no
 * pickup delivery, so this returns null.
 */
export const getPickupFeeByState = async (state: string): Promise<number | null> => {
  const settings = await getValidatedSettings();
  const rate = await prisma.shippingRate.findUnique({ where: { state: normalizeState(state) } });
  if (!rate || !rate.isActive) return null;
  const finalFee = rate.baseFeeKobo * (1 + settings.bufferPercentage / 100);
  return Math.round(Math.max(finalFee, settings.minimumFeeKobo));
};

export const getDefaultShippingFee = async () => {
  const settings = await getValidatedSettings();
  const base = settings.defaultFeeKobo;
  if (base === null || base === undefined) {
    throw new ShippingConfigError("No base shipping fee configured");
  }
  const buffer = base * (settings.bufferPercentage / 100);
  let finalFee = base + buffer;
  if (settings.minimumFeeKobo !== null && settings.minimumFeeKobo !== undefined && finalFee < settings.minimumFeeKobo) {
    finalFee = settings.minimumFeeKobo;
  }
  return Math.round(finalFee);
};

export const getShippingPreview = async (baseFee: number) => {
  const settings = await getValidatedSettings();
  const buffer = baseFee * (settings.bufferPercentage / 100);
  let finalFee = baseFee + buffer;
  if (settings.minimumFeeKobo !== null && settings.minimumFeeKobo !== undefined && finalFee < settings.minimumFeeKobo) {
    finalFee = settings.minimumFeeKobo;
  }
  return {
    base_fee: baseFee,
    buffer_fee: buffer,
    final_fee: Math.round(finalFee),
  };
};
