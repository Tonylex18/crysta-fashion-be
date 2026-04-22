import { Request, Response } from "express";
import {
  ShippingConfigError,
  deleteShippingRate,
  getDefaultShippingFee,
  getShippingFeeByState,
  getShippingPreview,
  getShippingSettings,
  listShippingRates,
  updateShippingSettings,
  upsertShippingRate,
} from "./shipping.service";

const parseNumber = (value: any) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const getShippingFee = async (req: Request, res: Response) => {
  try {
    const state = String(req.query.state || "").trim();
    if (!state) {
      return res.status(400).json({ error: "State is required" });
    }
    const fee = await getShippingFeeByState(state);
    return res.status(200).json({ state, fee_kobo: fee });
  } catch (error: any) {
    if (error instanceof ShippingConfigError) {
      return res.status(400).json({ error: "Shipping not configured" });
    }
    return res.status(500).json({ error: error.message || "Failed to get shipping fee" });
  }
};

export const getShippingSettingsController = async (_req: Request, res: Response) => {
  try {
    const settings = await getShippingSettings();
    return res.status(200).json({
      settings: settings
        ? {
            id: settings.id,
            buffer_percentage: settings.bufferPercentage,
            default_fee: settings.defaultFeeKobo,
            minimum_fee: settings.minimumFeeKobo,
          }
        : null,
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch settings" });
  }
};

export const updateShippingSettingsController = async (req: Request, res: Response) => {
  try {
    const bufferPercentage = parseNumber(req.body.buffer_percentage);
    const defaultFee = parseNumber(req.body.default_fee);
    const minimumFee = parseNumber(req.body.minimum_fee);

    if (bufferPercentage === null || defaultFee === null || minimumFee === null) {
      return res.status(400).json({ message: "buffer_percentage, default_fee and minimum_fee are required" });
    }

    const settings = await updateShippingSettings({
      buffer_percentage: bufferPercentage,
      default_fee: defaultFee,
      minimum_fee: minimumFee,
    });

    return res.status(200).json({
      settings: {
        id: settings.id,
        buffer_percentage: settings.bufferPercentage,
        default_fee: settings.defaultFeeKobo,
        minimum_fee: settings.minimumFeeKobo,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to update settings" });
  }
};

export const listShippingRatesController = async (_req: Request, res: Response) => {
  try {
    const rates = await listShippingRates();
    return res.status(200).json({
      rates: rates.map((rate: any) => ({
        id: rate.id,
        state: rate.state,
        base_fee: rate.baseFeeKobo,
        is_active: rate.isActive,
        last_updated: rate.lastUpdated,
      })),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch rates" });
  }
};

export const upsertShippingRateController = async (req: Request, res: Response) => {
  try {
    const state = String(req.body.state || "").trim();
    const baseFee = parseNumber(req.body.base_fee);
    const isActive = req.body.is_active;

    if (!state || baseFee === null) {
      return res.status(400).json({ message: "state and base_fee are required" });
    }

    const rate = await upsertShippingRate({
      state,
      base_fee: baseFee,
      is_active: isActive === undefined ? undefined : Boolean(isActive),
    });

    return res.status(200).json({
      rate: {
        id: rate.id,
        state: rate.state,
        base_fee: rate.baseFeeKobo,
        is_active: rate.isActive,
        last_updated: rate.lastUpdated,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to save rate" });
  }
};

export const deleteShippingRateController = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await deleteShippingRate(id);
    return res.status(200).json({ success: true });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to delete rate" });
  }
};

export const getShippingPreviewController = async (req: Request, res: Response) => {
  try {
    const baseFee = parseNumber(req.body.base_fee);
    if (baseFee === null) {
      return res.status(400).json({ message: "base_fee is required" });
    }
    const preview = await getShippingPreview(baseFee);
    return res.status(200).json(preview);
  } catch (error: any) {
    if (error instanceof ShippingConfigError) {
      return res.status(400).json({ error: "Shipping not configured" });
    }
    return res.status(500).json({ message: error.message || "Failed to compute preview" });
  }
};

export const getDefaultShippingFeeController = async (_req: Request, res: Response) => {
  try {
    const fee = await getDefaultShippingFee();
    return res.status(200).json({ fee_kobo: fee });
  } catch (error: any) {
    if (error instanceof ShippingConfigError) {
      return res.status(400).json({ error: "Shipping not configured" });
    }
    return res.status(500).json({ error: error.message || "Failed to get default fee" });
  }
};
