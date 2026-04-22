import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { getCurrentFlashSale, isFlashSaleTableMissingError, mapFlashSale } from "./flash-sale.service";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const parseDate = (value: unknown) => {
  if (!value || typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const normalizePayload = (body: Record<string, unknown>) => {
  const title = String(body.title || "").trim();
  const subtitle = String(body.subtitle || "").trim() || null;
  const ctaLabel = String(body.ctaLabel || "").trim() || null;
  const discountPercentage = Number(body.discountPercentage);
  const startsAt = parseDate(body.startsAt);
  const endsAt = parseDate(body.endsAt);
  const isEnabled =
    body.isEnabled === undefined ? true : body.isEnabled === true || body.isEnabled === "true";

  return {
    title,
    subtitle,
    ctaLabel,
    discountPercentage,
    startsAt,
    endsAt,
    isEnabled,
  };
};

const validatePayload = (payload: ReturnType<typeof normalizePayload>) => {
  if (!payload.title) return "Title is required";
  if (!Number.isFinite(payload.discountPercentage) || payload.discountPercentage <= 0 || payload.discountPercentage >= 100) {
    return "Discount percentage must be between 1 and 99";
  }
  if (!payload.startsAt || !payload.endsAt) return "Valid start and end dates are required";
  if (payload.startsAt >= payload.endsAt) return "End date must be later than start date";
  return null;
};

export const listFlashSales = async (_req: Request, res: Response) => {
  try {
    const flashSales = await prisma.flashSale.findMany({
      orderBy: [{ startsAt: "desc" }, { createdAt: "desc" }],
    });

    return res.status(200).json({
      success: true,
      data: flashSales.map(mapFlashSale),
    });
  } catch (error: any) {
    if (isFlashSaleTableMissingError(error)) {
      return res.status(200).json({
        success: true,
        data: [],
        message: "Flash sale table is not available yet. Run the latest Prisma migration to enable flash sales.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to fetch flash sales",
      error: error.message,
    });
  }
};

export const getActiveFlashSale = async (_req: Request, res: Response) => {
  try {
    const flashSale = await getCurrentFlashSale();
    return res.status(200).json({
      success: true,
      data: mapFlashSale(flashSale as any),
    });
  } catch (error: any) {
    if (isFlashSaleTableMissingError(error)) {
      return res.status(200).json({
        success: true,
        data: null,
        message: "Flash sale table is not available yet. Run the latest Prisma migration to enable flash sales.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to fetch active flash sale",
      error: error.message,
    });
  }
};

export const createFlashSale = async (req: Request, res: Response) => {
  try {
    const payload = normalizePayload(req.body || {});
    const validationError = validatePayload(payload);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    const flashSale = await prisma.$transaction(async (tx: any) => {
      if (payload.isEnabled) {
        await tx.flashSale.updateMany({
          where: { isEnabled: true },
          data: { isEnabled: false },
        });
      }

      return tx.flashSale.create({
        data: {
          title: payload.title,
          subtitle: payload.subtitle,
          ctaLabel: payload.ctaLabel,
          discountPercentage: Math.round(payload.discountPercentage),
          startsAt: payload.startsAt!,
          endsAt: payload.endsAt!,
          isEnabled: payload.isEnabled,
        },
      });
    });

    return res.status(201).json({
      success: true,
      message: "Flash sale created successfully",
      data: mapFlashSale(flashSale as any),
    });
  } catch (error: any) {
    if (isFlashSaleTableMissingError(error)) {
      return res.status(503).json({
        success: false,
        message: "Flash sale table is not available yet. Run the latest Prisma migration before creating flash sales.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to create flash sale",
      error: error.message,
    });
  }
};

export const updateFlashSale = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ success: false, message: "Invalid flash sale id" });
    }

    const existing = await prisma.flashSale.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Flash sale not found" });
    }

    const payload = normalizePayload({
      title: req.body.title ?? existing.title,
      subtitle: req.body.subtitle ?? existing.subtitle,
      ctaLabel: req.body.ctaLabel ?? existing.ctaLabel,
      discountPercentage: req.body.discountPercentage ?? existing.discountPercentage,
      startsAt: req.body.startsAt ?? existing.startsAt.toISOString(),
      endsAt: req.body.endsAt ?? existing.endsAt.toISOString(),
      isEnabled: req.body.isEnabled ?? existing.isEnabled,
    });

    const validationError = validatePayload(payload);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    const flashSale = await prisma.$transaction(async (tx: any) => {
      if (payload.isEnabled) {
        await tx.flashSale.updateMany({
          where: { isEnabled: true, NOT: { id } },
          data: { isEnabled: false },
        });
      }

      return tx.flashSale.update({
        where: { id },
        data: {
          title: payload.title,
          subtitle: payload.subtitle,
          ctaLabel: payload.ctaLabel,
          discountPercentage: Math.round(payload.discountPercentage),
          startsAt: payload.startsAt!,
          endsAt: payload.endsAt!,
          isEnabled: payload.isEnabled,
        },
      });
    });

    return res.status(200).json({
      success: true,
      message: "Flash sale updated successfully",
      data: mapFlashSale(flashSale as any),
    });
  } catch (error: any) {
    if (isFlashSaleTableMissingError(error)) {
      return res.status(503).json({
        success: false,
        message: "Flash sale table is not available yet. Run the latest Prisma migration before updating flash sales.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update flash sale",
      error: error.message,
    });
  }
};

export const deleteFlashSale = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!uuidRegex.test(id)) {
      return res.status(400).json({ success: false, message: "Invalid flash sale id" });
    }

    await prisma.flashSale.delete({ where: { id } });

    return res.status(200).json({
      success: true,
      message: "Flash sale deleted successfully",
    });
  } catch (error: any) {
    if (isFlashSaleTableMissingError(error)) {
      return res.status(503).json({
        success: false,
        message: "Flash sale table is not available yet. Run the latest Prisma migration before deleting flash sales.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to delete flash sale",
      error: error.message,
    });
  }
};
