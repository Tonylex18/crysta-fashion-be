import { prisma } from "../../utils/prisma";

type ProductLike = {
  price?: number | null;
  priceKobo?: number | null;
  compareAtPrice?: number | null;
};

export type FlashSaleRecord = {
  id: string;
  title: string;
  subtitle?: string | null;
  discountPercentage: number;
  startsAt: Date;
  endsAt: Date;
  isEnabled: boolean;
  ctaLabel?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export const isFlashSaleTableMissingError = (error: any) =>
  error?.code === "P2021" && error?.meta?.modelName === "FlashSale";

export const mapFlashSale = (flashSale: FlashSaleRecord | null) => {
  if (!flashSale) {
    return null;
  }

  return {
    id: flashSale.id,
    title: flashSale.title,
    subtitle: flashSale.subtitle ?? undefined,
    discountPercentage: flashSale.discountPercentage,
    startsAt: flashSale.startsAt,
    endsAt: flashSale.endsAt,
    isEnabled: flashSale.isEnabled,
    ctaLabel: flashSale.ctaLabel ?? undefined,
    createdAt: flashSale.createdAt,
    updatedAt: flashSale.updatedAt,
  };
};

export const getCurrentFlashSale = async (now = new Date()) => {
  try {
    return await prisma.flashSale.findFirst({
      where: {
        isEnabled: true,
        startsAt: { lte: now },
        endsAt: { gte: now },
      },
      orderBy: [{ startsAt: "desc" }, { updatedAt: "desc" }],
    });
  } catch (error: any) {
    if (isFlashSaleTableMissingError(error)) {
      console.warn("FlashSale table is missing. Returning no active flash sale.");
      return null;
    }

    throw error;
  }
};

export const resolveProductBasePriceKobo = (product: ProductLike) => {
  if (Number.isFinite(product.priceKobo ?? NaN)) {
    return Math.round(product.priceKobo ?? 0);
  }

  if (Number.isFinite(product.price ?? NaN)) {
    return Math.round((product.price ?? 0) * 100);
  }

  return 0;
};

const toPrice = (kobo: number) => Number((kobo / 100).toFixed(2));

export const getProductPricing = (product: ProductLike, flashSale?: FlashSaleRecord | null) => {
  const basePriceKobo = resolveProductBasePriceKobo(product);
  const basePrice = toPrice(basePriceKobo);
  const manualCompareAt =
    typeof product.compareAtPrice === "number" && Number.isFinite(product.compareAtPrice)
      ? product.compareAtPrice
      : undefined;

  if (!flashSale) {
    const displayCompareAt =
      manualCompareAt && manualCompareAt > basePrice ? manualCompareAt : undefined;

    return {
      basePrice,
      basePriceKobo,
      displayPrice: basePrice,
      displayPriceKobo: basePriceKobo,
      displayCompareAtPrice: displayCompareAt,
      flashSaleActive: false,
      flashSaleName: undefined,
      flashSaleDiscountPercentage: undefined,
      discountPercentage:
        displayCompareAt && displayCompareAt > basePrice
          ? Math.round(((displayCompareAt - basePrice) / displayCompareAt) * 100)
          : 0,
    };
  }

  const salePriceKobo = Math.max(
    0,
    Math.round(basePriceKobo * ((100 - flashSale.discountPercentage) / 100)),
  );
  const displayPriceKobo = Math.min(basePriceKobo, salePriceKobo);
  const displayPrice = toPrice(displayPriceKobo);
  const displayCompareAtPrice = basePrice > displayPrice ? basePrice : manualCompareAt;

  return {
    basePrice,
    basePriceKobo,
    displayPrice,
    displayPriceKobo,
    displayCompareAtPrice,
    flashSaleActive: displayPriceKobo < basePriceKobo,
    flashSaleName: flashSale.title,
    flashSaleDiscountPercentage: flashSale.discountPercentage,
    discountPercentage:
      displayCompareAtPrice && displayCompareAtPrice > displayPrice
        ? Math.round(((displayCompareAtPrice - displayPrice) / displayCompareAtPrice) * 100)
        : 0,
  };
};
