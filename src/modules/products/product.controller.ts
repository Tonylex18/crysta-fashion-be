import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { isAdminRequest } from "../../shared/middleware/optional-authenticate";
import { getCurrentFlashSale, getProductPricing } from "../flash-sales/flash-sale.service";
import { createAdminNotificationsForChannel } from "../notifications/admin-notification.service";
import { dedupeProductUploads } from "../../utils/multer/dedupe-images";
import { deleteImagesByUrl, ImageStorageError, uploadImages, withUploadCleanup } from "../../utils/storage/image-storage";
import { CATEGORY_VISIBLE, isShopperVisible, SHOPPER_VISIBLE } from "./product-visibility";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOW_STOCK_THRESHOLD = 5;

const slugify = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

const computeStockStatus = (stock: number) => {
  if (stock === 0) return "out_of_stock";
  if (stock <= LOW_STOCK_THRESHOLD) return "low_stock";
  return "in_stock";
};

const notifyLowStockTransition = async (product: { id: string; name: string; stock: number }, previousStock?: number) => {
  const crossedIntoLowStock =
    product.stock <= LOW_STOCK_THRESHOLD &&
    (previousStock === undefined || previousStock > LOW_STOCK_THRESHOLD);

  if (!crossedIntoLowStock) {
    return;
  }

  await createAdminNotificationsForChannel("lowStockAlerts", {
    type: "low_stock",
    title: "Low stock alert",
    message: `${product.name} is low in stock (${product.stock} left).`,
    link: "/products",
    metadata: { productId: product.id, stock: product.stock },
  });
};

const mapCategory = (category: any) =>
  category
    ? {
        _id: category.id,
        id: category.id,
        name: category.name,
        slug: category.slug,
        description: category.description ?? undefined,
        parent_id: category.parent
          ? {
              _id: category.parent.id,
              id: category.parent.id,
              name: category.parent.name,
              slug: category.parent.slug,
            }
          : category.parentId ?? null,
      }
    : undefined;

export const mapProduct = (product: any, flashSale?: any) => {
  const pricing = getProductPricing(product, flashSale);
  const stockStatus = computeStockStatus(product.stock);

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
    rating: product.ratingAverage ?? 0,
    rating_count: product.ratingCount ?? 0,
    flashSaleActive: pricing.flashSaleActive,
    flash_sale_active: pricing.flashSaleActive,
    flashSaleName: pricing.flashSaleName ?? undefined,
    flash_sale_name: pricing.flashSaleName ?? undefined,
    flashSaleDiscountPercentage: pricing.flashSaleDiscountPercentage ?? undefined,
    flash_sale_discount_percentage: pricing.flashSaleDiscountPercentage ?? undefined,
    tags: product.tags ?? [],
    metaTitle: product.metaTitle ?? undefined,
    metaDescription: product.metaDescription ?? undefined,
    discountPercentage: pricing.discountPercentage,
    stockStatus,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
};

const parseArray = (value: any): string[] => {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
};

const parseBoolean = (value: any) => value === true || value === "true";

// Add Product
export const addProduct = async (req: Request, res: Response) => {
  try {
    const {
      name,
      price,
      category_id,
      description,
      sizes,
      colors,
      stock,
      featured,
      compareAtPrice,
      sku,
      weight,
      weight_grams,
      is_fragile,
      is_oversize,
      tags,
      metaTitle,
      metaDescription,
    } = req.body;

    const files = (req as any).files;
    const singleFile = (req as any).file;

    if (!name || !price || !category_id) {
      return res.status(400).json({
        success: false,
        message: "Name, price, and category are required fields",
      });
    }

    const category = await prisma.category.findUnique({
      where: { id: category_id },
    });
    if (!category) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID",
      });
    }

    const slug = slugify(name);

    const existingProduct = await prisma.product.findFirst({
      where: {
        OR: [{ name: name.trim() }, { slug }],
      },
    });

    if (existingProduct) {
      return res.status(409).json({
        success: false,
        message: "Product with this name already exists",
      });
    }

    const parsedFeatured = parseBoolean(featured);
    const parsedStock = stock ? parseInt(stock, 10) : 0;
    const parsedCompareAtPrice = compareAtPrice ? parseFloat(compareAtPrice) : undefined;
    const parsedPrice = parseFloat(price);

    if (!Number.isFinite(parsedPrice)) {
      return res.status(400).json({
        success: false,
        message: "Price must be a valid number",
      });
    }
    const parsedPriceKobo = Math.round(parsedPrice * 100);

    const parsedWeight = weight ? parseFloat(weight) : undefined;
    const parsedWeightGrams = weight_grams
      ? parseInt(weight_grams, 10)
      : Number.isFinite(parsedWeight)
        ? Math.round((parsedWeight ?? 0) * 1000)
        : 0;

    if (!Number.isFinite(parsedWeightGrams)) {
      return res.status(400).json({
        success: false,
        message: "Weight must be a valid number",
      });
    }

    if (parsedCompareAtPrice !== undefined && parsedCompareAtPrice > 0 && parsedCompareAtPrice < parsedPrice) {
      return res.status(400).json({
        success: false,
        message: "Compare at price must be greater than or equal to the selling price",
      });
    }

    const parsedIsFragile = parseBoolean(is_fragile);
    const parsedIsOversize = parseBoolean(is_oversize);

    const parsedSizes = parseArray(sizes);
    const parsedColors = parseArray(colors);
    const parsedTags = parseArray(tags).map((tag) => tag.toLowerCase());

    const mainUpload: Express.Multer.File | undefined = files?.image_url?.[0] ?? singleFile;
    const galleryUploads: Express.Multer.File[] =
      files?.images && files.images.length > 0
        ? files.images
        : files?.image_url && files.image_url.length > 1
          ? files.image_url.slice(1)
          : [];

    // The same photo picked as main and gallery image would otherwise be stored twice.
    const { gallery } = await dedupeProductUploads(mainUpload, galleryUploads);
    const uploaded = await uploadImages([...(mainUpload ? [mainUpload] : []), ...gallery], "products");
    const finalImageUrl: string | undefined = mainUpload ? uploaded[0].url : undefined;
    const finalImages: string[] = uploaded.slice(mainUpload ? 1 : 0).map((ref) => ref.url);

    const resolvedMetaTitle = metaTitle?.trim() || name.trim().substring(0, 60);
    const resolvedMetaDescription = metaDescription?.trim() || (description ? description.trim().substring(0, 160) : undefined);

    const product = await withUploadCleanup(uploaded, () => prisma.product.create({
      data: {
        name: name.trim(),
        slug,
        description: description?.trim(),
        price: parsedPrice,
        priceKobo: parsedPriceKobo,
        compareAtPrice: parsedCompareAtPrice,
        category: { connect: { id: category_id } },
        imageUrl: finalImageUrl,
        images: finalImages,
        sizes: parsedSizes,
        colors: parsedColors,
        stock: parsedStock,
        featured: parsedFeatured,
        sku: sku?.trim() || undefined,
        weight: parsedWeight,
        weightGrams: parsedWeightGrams,
        isFragile: parsedIsFragile,
        isOversize: parsedIsOversize,
        tags: parsedTags,
        metaTitle: resolvedMetaTitle,
        metaDescription: resolvedMetaDescription,
        isActive: true,
      },
      include: {
        category: true,
      },
    }));

    await notifyLowStockTransition(product);

    return res.status(201).json({
      success: true,
      message: "Product created successfully",
      data: mapProduct(product),
    });
  } catch (error: any) {
    if (error instanceof ImageStorageError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error("Add product error:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        success: false,
        message: "Product with this slug or SKU already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to add product",
      error: error.message,
    });
  }
};

// Get All Products with filtering, sorting, and pagination
export const getAllProducts = async (req: Request, res: Response) => {
  try {
    const {
      page = 1,
      limit = 10,
      sort = "-createdAt",
      category,
      featured,
      excludeFeatured,
      minPrice,
      maxPrice,
      minRatingCount,
      search,
      topRated,
      isActive = "true",
      inStock,
    } = req.query;

    const where: any = {};

    // Only admins may list hidden products, or products in a hidden category.
    if (!isAdminRequest(req)) {
      where.isActive = true;
      where.AND = [CATEGORY_VISIBLE];
    } else if (isActive !== "all") {
      where.isActive = isActive === "true";
    }

    if (category) {
      where.categoryId = category;
    }

    if (featured !== undefined) {
      where.featured = featured === "true";
    }

    if (excludeFeatured === "true") {
      where.featured = false;
    }

    if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = Number(minPrice);
      if (maxPrice) where.price.lte = Number(maxPrice);
    }

    if (minRatingCount !== undefined) {
      const parsedMinRatingCount = Number(minRatingCount);
      if (Number.isFinite(parsedMinRatingCount) && parsedMinRatingCount >= 0) {
        where.ratingCount = { gte: parsedMinRatingCount };
      }
    }

    if (topRated === "true") {
      where.ratingCount = {
        ...(where.ratingCount || {}),
        gt: 0,
      };
    }

    if (inStock === "true") {
      where.stock = { gt: 0 };
    }

    if (search && typeof search === "string" && search.trim()) {
      const query = search.trim();
      where.OR = [
        { name: { contains: query, mode: "insensitive" } },
        { description: { contains: query, mode: "insensitive" } },
        { tags: { has: query.toLowerCase() } },
      ];
    }

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    let orderBy: any = { createdAt: "desc" };
    if (typeof sort === "string" && sort.length > 0) {
      const direction = sort.startsWith("-") ? "desc" : "asc";
      const field = sort.replace("-", "");
      const sortable = ["createdAt", "price", "stock", "name", "updatedAt", "ratingAverage", "ratingCount"];
      if (sortable.includes(field)) {
        orderBy = { [field]: direction };
      }
    }

    if (topRated === "true" && sort === "-createdAt") {
      orderBy = [{ ratingAverage: "desc" }, { ratingCount: "desc" }, { createdAt: "desc" }];
    }

    const [products, total, flashSale] = await Promise.all([
      prisma.product.findMany({
        where,
        include: { category: { include: { parent: true } } },
        orderBy,
        skip,
        take: limitNum,
      }),
      prisma.product.count({ where }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      data: products.map((product: any) => mapProduct(product, flashSale)),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalProducts: total,
        limit: limitNum,
        hasNextPage: pageNum < Math.ceil(total / limitNum),
        hasPrevPage: pageNum > 1,
      },
    });
  } catch (error: any) {
    console.error("Get all products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch products",
      error: error.message,
    });
  }
};

// Get Single Product by ID or Slug
export const getProductById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    let product = null;

    if (uuidRegex.test(id)) {
      product = await prisma.product.findUnique({
        where: { id },
        include: { category: { include: { parent: true } } },
      });
    } else {
      product = await prisma.product.findFirst({
        where: { slug: id },
        include: { category: { include: { parent: true } } },
      });
    }

    // Hidden products, and products in a hidden category, are only visible to admins.
    if (!product || (!isShopperVisible(product) && !isAdminRequest(req))) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const flashSale = await getCurrentFlashSale();

    return res.status(200).json({
      success: true,
      data: mapProduct(product, flashSale),
    });
  } catch (error: any) {
    console.error("Get product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch product",
      error: error.message,
    });
  }
};

// Update Product
export const updateProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updateData = { ...req.body } as any;
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID format",
      });
    }

    if (updateData.category_id) {
      const category = await prisma.category.findUnique({
        where: { id: updateData.category_id },
      });
      if (!category) {
        return res.status(400).json({
          success: false,
          message: "Invalid category ID format",
        });
      }
    }

    const fieldsToParseAsJSON = ["sizes", "colors", "tags"];
    fieldsToParseAsJSON.forEach((field) => {
      if (updateData[field] && typeof updateData[field] === "string") {
        try {
          updateData[field] = JSON.parse(updateData[field]);
        } catch (e) {
          console.error(`Failed to parse ${field}:`, e);
        }
      }
    });

    if (updateData.featured !== undefined) {
      updateData.featured = parseBoolean(updateData.featured);
    }

    if (updateData.is_active !== undefined) {
      updateData.isActive = parseBoolean(updateData.is_active);
    }

    const numericFields = ["price", "stock", "compareAtPrice", "weight", "weight_grams"];
    numericFields.forEach((field) => {
      if (updateData[field] !== undefined && updateData[field] !== "") {
        updateData[field] = parseFloat(updateData[field]);
      }
    });

    const currentProduct = await prisma.product.findUnique({
      where: { id },
    });
    if (!currentProduct) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    if (updateData.compareAtPrice !== undefined) {
      const priceToCompare = updateData.price !== undefined ? updateData.price : currentProduct.price;
      if (updateData.compareAtPrice > 0 && priceToCompare && updateData.compareAtPrice < priceToCompare) {
        return res.status(400).json({
          success: false,
          message: "Compare at price must be greater than or equal to the selling price",
        });
      }
    }

    // Image URLs only ever come from our own uploads, never from the request body.
    delete updateData.imageUrl;
    delete updateData.images;

    let uploaded: { url: string }[] = [];
    const newMain = files?.image_url?.[0];
    const newGallery = files?.images || [];
    if (newMain || newGallery.length > 0) {
      // Skip uploads that repeat the main image or an image the product already has,
      // and drop an existing gallery image that is the same as a new main image.
      const { gallery, existingGalleryDuplicatingMain } = await dedupeProductUploads(newMain, newGallery, {
        imageUrl: currentProduct.imageUrl,
        images: currentProduct.images,
      });
      uploaded = await uploadImages([...(newMain ? [newMain] : []), ...gallery], "products");
      if (newMain) updateData.imageUrl = uploaded[0].url;
      const imageUrls = uploaded.slice(newMain ? 1 : 0).map((ref) => ref.url);
      const keptExisting = (currentProduct.images || []).filter(
        (url) => !existingGalleryDuplicatingMain.includes(url)
      );
      if (imageUrls.length > 0 || keptExisting.length !== (currentProduct.images || []).length) {
        updateData.images = [...keptExisting, ...imageUrls];
      }
    }

    delete updateData.slug;

    const resolvedSizes = updateData.sizes ? parseArray(updateData.sizes) : undefined;
    const resolvedColors = updateData.colors ? parseArray(updateData.colors) : undefined;
    const resolvedTags = updateData.tags ? parseArray(updateData.tags).map((tag: string) => tag.toLowerCase()) : undefined;

    const weightGrams = updateData.weight_grams
      ? Math.round(updateData.weight_grams)
      : updateData.weight
        ? Math.round(updateData.weight * 1000)
        : undefined;

    const price = updateData.price !== undefined ? Number(updateData.price) : undefined;
    const priceKobo = price !== undefined ? Math.round(price * 100) : undefined;

    const product = await withUploadCleanup(uploaded, () => prisma.product.update({
      where: { id },
      data: {
        name: updateData.name ? updateData.name.trim() : undefined,
        description: updateData.description ? updateData.description.trim() : undefined,
        price: price,
        priceKobo,
        compareAtPrice: updateData.compareAtPrice,
        imageUrl: updateData.imageUrl,
        images: updateData.images,
        sizes: resolvedSizes,
        colors: resolvedColors,
        stock: updateData.stock !== undefined ? Math.max(0, Math.round(updateData.stock)) : undefined,
        sku: updateData.sku ? updateData.sku.trim() : undefined,
        weight: updateData.weight,
        weightGrams: weightGrams,
        isFragile: updateData.is_fragile !== undefined ? parseBoolean(updateData.is_fragile) : undefined,
        isOversize: updateData.is_oversize !== undefined ? parseBoolean(updateData.is_oversize) : undefined,
        featured: updateData.featured,
        isActive: updateData.isActive,
        tags: resolvedTags,
        metaTitle: updateData.metaTitle ? updateData.metaTitle.trim() : undefined,
        metaDescription: updateData.metaDescription ? updateData.metaDescription.trim() : undefined,
        category: updateData.category_id ? { connect: { id: updateData.category_id } } : undefined,
      },
      include: { category: true },
    }));

    // Remove images the product no longer uses (a replaced main image, or a gallery
    // image dropped because it repeats the new main image).
    const nowUsed = new Set([product.imageUrl, ...(product.images || [])]);
    await deleteImagesByUrl(
      [currentProduct.imageUrl, ...(currentProduct.images || [])].filter((url) => url && !nowUsed.has(url))
    );

    await notifyLowStockTransition(product, currentProduct.stock);

    return res.status(200).json({
      success: true,
      message: "Product updated successfully",
      data: mapProduct(product),
    });
  } catch (error: any) {
    if (error instanceof ImageStorageError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error("Update product error:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        success: false,
        message: "Product with this SKU already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update product",
      error: error.message,
    });
  }
};

// Delete Product (Hard Delete)
export const deleteProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID format",
      });
    }

    const product = await prisma.product.findUnique({
      where: { id },
      include: { category: true },
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const deletedProduct = await prisma.product.delete({
      where: { id },
      include: { category: true },
    });
    await deleteImagesByUrl([deletedProduct.imageUrl, ...(deletedProduct.images || [])]);

    return res.status(200).json({
      success: true,
      message: "Product deleted successfully",
      data: mapProduct(deletedProduct),
    });
  } catch (error: any) {
    console.error("Delete product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete product",
      error: error.message,
    });
  }
};

// Soft Delete (Deactivate) Product
export const deactivateProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID format",
      });
    }

    const product = await prisma.product.update({
      where: { id },
      data: { isActive: false },
      include: { category: true },
    });

    return res.status(200).json({
      success: true,
      message: "Product deactivated successfully",
      data: mapProduct(product),
    });
  } catch (error: any) {
    console.error("Deactivate product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to deactivate product",
      error: error.message,
    });
  }
};

// Activate Product
export const activateProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID format",
      });
    }

    const product = await prisma.product.update({
      where: { id },
      data: { isActive: true },
      include: { category: true },
    });

    return res.status(200).json({
      success: true,
      message: "Product activated successfully",
      data: mapProduct(product),
    });
  } catch (error: any) {
    console.error("Activate product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to activate product",
      error: error.message,
    });
  }
};

// Update Stock
export const updateStock = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { quantity, operation = "set" } = req.body;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID format",
      });
    }

    if (quantity === undefined || !Number.isInteger(quantity)) {
      return res.status(400).json({
        success: false,
        message: "Quantity must be a valid integer",
      });
    }

    const product = await prisma.product.findUnique({ where: { id } });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    let newStock = product.stock;
    switch (operation) {
      case "add":
        newStock += quantity;
        break;
      case "subtract":
        newStock = Math.max(0, newStock - quantity);
        break;
      case "set":
      default:
        newStock = Math.max(0, quantity);
        break;
    }

    const updated = await prisma.product.update({
      where: { id },
      data: { stock: newStock },
    });

    await notifyLowStockTransition(updated, product.stock);

    return res.status(200).json({
      success: true,
      message: "Stock updated successfully",
      data: {
        _id: updated.id,
        name: updated.name,
        stock: updated.stock,
        stockStatus: computeStockStatus(updated.stock),
      },
    });
  } catch (error: any) {
    console.error("Update stock error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update stock",
      error: error.message,
    });
  }
};

// Get Featured Products
export const getFeaturedProducts = async (req: Request, res: Response) => {
  try {
    const { limit = 10 } = req.query;
    const limitNum = Math.min(50, Math.max(1, parseInt(limit as string, 10)));

    const [products, flashSale] = await Promise.all([
      prisma.product.findMany({
        where: { ...SHOPPER_VISIBLE, featured: true },
        include: { category: { include: { parent: true } } },
        take: limitNum,
        orderBy: { createdAt: "desc" },
      }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      count: products.length,
      data: products.map((product: any) => mapProduct(product, flashSale)),
    });
  } catch (error: any) {
    console.error("Get featured products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch featured products",
      error: error.message,
    });
  }
};

export const getTopRatedProducts = async (req: Request, res: Response) => {
  try {
    const { limit = 10 } = req.query;
    const limitNum = Math.min(50, Math.max(1, parseInt(limit as string, 10)));

    const [products, flashSale] = await Promise.all([
      prisma.product.findMany({
        where: { ...SHOPPER_VISIBLE, ratingCount: { gt: 0 } },
        include: { category: { include: { parent: true } } },
        take: limitNum,
        orderBy: [{ ratingAverage: "desc" }, { ratingCount: "desc" }, { createdAt: "desc" }],
      }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      count: products.length,
      data: products.map((product: any) => mapProduct(product, flashSale)),
    });
  } catch (error: any) {
    console.error("Get top rated products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch top rated products",
      error: error.message,
    });
  }
};

// Get Products by Category
export const getProductsByCategory = async (req: Request, res: Response) => {
  try {
    const { categoryId } = req.params;
    const { page = 1, limit = 10, sort = "-createdAt" } = req.query;

    if (!uuidRegex.test(categoryId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID format",
      });
    }

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    let orderBy: any = { createdAt: "desc" };
    if (typeof sort === "string" && sort.length > 0) {
      const direction = sort.startsWith("-") ? "desc" : "asc";
      const field = sort.replace("-", "");
      const sortable = ["createdAt", "price", "stock", "name", "updatedAt"];
      if (sortable.includes(field)) {
        orderBy = { [field]: direction };
      }
    }

    const [products, total, flashSale] = await Promise.all([
      prisma.product.findMany({
        where: { ...SHOPPER_VISIBLE, categoryId },
        include: { category: { include: { parent: true } } },
        orderBy,
        skip,
        take: limitNum,
      }),
      prisma.product.count({ where: { ...SHOPPER_VISIBLE, categoryId } }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      data: products.map((product: any) => mapProduct(product, flashSale)),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalProducts: total,
        limit: limitNum,
      },
    });
  } catch (error: any) {
    console.error("Get products by category error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch products by category",
      error: error.message,
    });
  }
};

// Search Products
export const searchProducts = async (req: Request, res: Response) => {
  try {
    const { q, page = 1, limit = 10 } = req.query;

    if (!q || typeof q !== "string" || q.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: "Search query is required",
      });
    }

    const query = q.trim();
    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    const where = {
      ...SHOPPER_VISIBLE,
      OR: [
        { name: { contains: query, mode: "insensitive" } },
        { description: { contains: query, mode: "insensitive" } },
        { tags: { has: query.toLowerCase() } },
      ],
    } as any;

    const [products, total, flashSale] = await Promise.all([
      prisma.product.findMany({
        where,
        include: { category: true },
        skip,
        take: limitNum,
      }),
      prisma.product.count({ where }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      query: q,
      data: products.map((product: any) => mapProduct(product, flashSale)),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalResults: total,
        limit: limitNum,
      },
    });
  } catch (error: any) {
    console.error("Search products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to search products",
      error: error.message,
    });
  }
};

// Get Low Stock Products
export const getLowStockProducts = async (req: Request, res: Response) => {
  try {
    const { threshold = 5, page = 1, limit = 20 } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    const thresholdNum = Math.max(1, parseInt(threshold as string, 10));

    const where = {
      stock: { lte: thresholdNum, gt: 0 },
      isActive: true,
    } as any;

    const [products, total, flashSale] = await Promise.all([
      prisma.product.findMany({
        where,
        include: { category: true },
        orderBy: { stock: "asc" },
        skip,
        take: limitNum,
      }),
      prisma.product.count({ where }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      threshold: thresholdNum,
      data: products.map((product: any) => mapProduct(product, flashSale)),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalProducts: total,
        limit: limitNum,
      },
    });
  } catch (error: any) {
    console.error("Get low stock products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch low stock products",
      error: error.message,
    });
  }
};

// Get Out of Stock Products
export const getOutOfStockProducts = async (req: Request, res: Response) => {
  try {
    const { page = 1, limit = 20 } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    const where = {
      stock: 0,
      isActive: true,
    } as any;

    const [products, total, flashSale] = await Promise.all([
      prisma.product.findMany({
        where,
        include: { category: true },
        orderBy: { updatedAt: "desc" },
        skip,
        take: limitNum,
      }),
      prisma.product.count({ where }),
      getCurrentFlashSale(),
    ]);

    return res.status(200).json({
      success: true,
      data: products.map((product: any) => mapProduct(product, flashSale)),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalProducts: total,
        limit: limitNum,
      },
    });
  } catch (error: any) {
    console.error("Get out of stock products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch out of stock products",
      error: error.message,
    });
  }
};

// Bulk Update Products
export const bulkUpdateProducts = async (req: Request, res: Response) => {
  try {
    const { productIds, updateData } = req.body;

    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Product IDs array is required",
      });
    }

    if (!updateData || Object.keys(updateData).length === 0) {
      return res.status(400).json({
        success: false,
        message: "Update data is required",
      });
    }

    const invalidIds = productIds.filter((item) => !uuidRegex.test(item));
    if (invalidIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Some product IDs are invalid",
        invalidIds,
      });
    }

    delete updateData.slug;

    const result = await prisma.product.updateMany({
      where: { id: { in: productIds } },
      data: updateData,
    });

    return res.status(200).json({
      success: true,
      message: "Products updated successfully",
      data: {
        matched: result.count,
        modified: result.count,
      },
    });
  } catch (error: any) {
    console.error("Bulk update error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to bulk update products",
      error: error.message,
    });
  }
};

// Bulk Delete Products
export const bulkDeleteProducts = async (req: Request, res: Response) => {
  try {
    const { productIds } = req.body;

    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Product IDs array is required",
      });
    }

    const invalidIds = productIds.filter((item) => !uuidRegex.test(item));
    if (invalidIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Some product IDs are invalid",
        invalidIds,
      });
    }

    const doomedImages = await prisma.product.findMany({
      where: { id: { in: productIds } },
      select: { imageUrl: true, images: true },
    });
    const result = await prisma.product.deleteMany({
      where: { id: { in: productIds } },
    });
    await deleteImagesByUrl(doomedImages.flatMap((p) => [p.imageUrl, ...(p.images || [])]));

    return res.status(200).json({
      success: true,
      message: "Products deleted successfully",
      data: {
        deletedCount: result.count,
      },
    });
  } catch (error: any) {
    console.error("Bulk delete error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to bulk delete products",
      error: error.message,
    });
  }
};

// Get Product Statistics
export const getProductStats = async (_req: Request, res: Response) => {
  try {
    const [
      totalProducts,
      activeProducts,
      inactiveProducts,
      featuredProducts,
      outOfStock,
      lowStock,
      products
    ] = await Promise.all([
      prisma.product.count(),
      prisma.product.count({ where: { isActive: true } }),
      prisma.product.count({ where: { isActive: false } }),
      prisma.product.count({ where: { featured: true, isActive: true } }),
      prisma.product.count({ where: { stock: 0, isActive: true } }),
      prisma.product.count({ where: { stock: { lte: 5, gt: 0 }, isActive: true } }),
      prisma.product.findMany({ where: { isActive: true }, select: { price: true, stock: true } }),
    ]);

    const totalInventoryValue = products.reduce((sum: number, item: { price: number | null; stock: number }) => {
      const price = item.price ?? 0;
      return sum + price * item.stock;
    }, 0);

    return res.status(200).json({
      success: true,
      data: {
        totalProducts,
        activeProducts,
        inactiveProducts,
        featuredProducts,
        outOfStock,
        lowStock,
        totalInventoryValue,
      },
    });
  } catch (error: any) {
    console.error("Get product stats error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch product statistics",
      error: error.message,
    });
  }
};

export const productRoutes = {
  addProduct,
  getAllProducts,
  getProductById,
  updateProduct,
  deleteProduct,
  deactivateProduct,
  activateProduct,
  updateStock,
  getFeaturedProducts,
  getTopRatedProducts,
  getProductsByCategory,
  searchProducts,
  getLowStockProducts,
  getOutOfStockProducts,
  bulkUpdateProducts,
  bulkDeleteProducts,
  getProductStats,
};
