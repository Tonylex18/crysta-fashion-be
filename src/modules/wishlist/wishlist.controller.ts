import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { getCurrentFlashSale, getProductPricing } from "../flash-sales/flash-sale.service";

const mapCategory = (category: any) =>
  category
    ? {
        _id: category.id,
        name: category.name,
        slug: category.slug,
        description: category.description ?? undefined,
      }
    : undefined;

const mapProduct = (product: any, flashSale?: any) => {
  const pricing = getProductPricing(product, flashSale);

  return {
    _id: product.id,
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description ?? undefined,
    price: product.price ?? undefined,
    price_kobo: product.priceKobo ?? undefined,
    compareAtPrice: product.compareAtPrice ?? undefined,
    originalPrice: pricing.basePrice,
    original_price: pricing.basePrice,
    originalPriceKobo: pricing.basePriceKobo,
    original_price_kobo: pricing.basePriceKobo,
    displayPrice: pricing.displayPrice,
    display_price: pricing.displayPrice,
    displayPriceKobo: pricing.displayPriceKobo,
    display_price_kobo: pricing.displayPriceKobo,
    displayCompareAtPrice: pricing.displayCompareAtPrice ?? undefined,
    display_compare_at_price: pricing.displayCompareAtPrice ?? undefined,
    flashSaleActive: pricing.flashSaleActive,
    flash_sale_active: pricing.flashSaleActive,
    flashSaleName: pricing.flashSaleName ?? undefined,
    flash_sale_name: pricing.flashSaleName ?? undefined,
    flashSaleDiscountPercentage: pricing.flashSaleDiscountPercentage ?? undefined,
    flash_sale_discount_percentage: pricing.flashSaleDiscountPercentage ?? undefined,
    category_id: product.category ? mapCategory(product.category) : product.categoryId ?? undefined,
    image_url: product.imageUrl ?? undefined,
    images: product.images ?? [],
    sizes: product.sizes ?? [],
    colors: product.colors ?? [],
    stock: product.stock,
    sku: product.sku ?? undefined,
    weight: product.weight ?? undefined,
    weight_grams: product.weightGrams,
    is_fragile: product.isFragile,
    is_oversize: product.isOversize,
    featured: product.featured,
    isActive: product.isActive,
    tags: product.tags ?? [],
    metaTitle: product.metaTitle ?? undefined,
    metaDescription: product.metaDescription ?? undefined,
    discountPercentage: pricing.discountPercentage,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
};

export const getWishlist = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const [items, flashSale] = await Promise.all([
      prisma.wishlistItem.findMany({
        where: { userId },
        include: { product: { include: { category: true } } },
        orderBy: { createdAt: "desc" },
      }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      items: items.map((item: any) => ({
        id: item.id,
        product: mapProduct(item.product, flashSale),
        createdAt: item.createdAt,
      })),
    });
  } catch (error: any) {
    console.error("Get wishlist error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch wishlist",
      error: error.message,
    });
  }
};

export const addWishlistItem = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const { product_id } = req.body;
    if (!product_id) {
      return res.status(400).json({ success: false, message: "product_id is required" });
    }

    const [product, flashSale] = await Promise.all([
      prisma.product.findUnique({
        where: { id: product_id },
        include: { category: true },
      }),
      getCurrentFlashSale(),
    ]);
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const existing = await prisma.wishlistItem.findUnique({
      where: { userId_productId: { userId, productId: product_id } },
    });

    if (existing) {
      return res.status(200).json({
        success: true,
        message: "Already in wishlist",
        item: { id: existing.id, product: mapProduct(product, flashSale), createdAt: existing.createdAt },
      });
    }

    const created = await prisma.wishlistItem.create({
      data: { userId, productId: product_id },
    });

    return res.status(201).json({
      success: true,
      message: "Added to wishlist",
      item: { id: created.id, product: mapProduct(product, flashSale), createdAt: created.createdAt },
    });
  } catch (error: any) {
    console.error("Add wishlist item error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to add wishlist item",
      error: error.message,
    });
  }
};

export const removeWishlistItem = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const { product_id } = req.params;
    if (!product_id) {
      return res.status(400).json({ success: false, message: "product_id is required" });
    }

    await prisma.wishlistItem.deleteMany({
      where: { userId, productId: product_id },
    });

    return res.status(200).json({
      success: true,
      message: "Removed from wishlist",
    });
  } catch (error: any) {
    console.error("Remove wishlist item error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to remove wishlist item",
      error: error.message,
    });
  }
};
