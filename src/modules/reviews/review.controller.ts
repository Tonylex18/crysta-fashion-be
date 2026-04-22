import { Request, Response } from "express";
import { OrderStatus } from "../../generated/prisma/client";
import { prisma } from "../../utils/prisma";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const normalizeText = (value?: string) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const recomputeProductRating = async (productId: string) => {
  const summary = await prisma.review.aggregate({
    where: { productId },
    _avg: { rating: true },
    _count: { rating: true },
  });

  await prisma.product.update({
    where: { id: productId },
    data: {
      ratingAverage: summary._avg.rating ?? 0,
      ratingCount: summary._count.rating ?? 0,
    },
  });
};

const mapReview = (review: any) => ({
  id: review.id,
  rating: review.rating,
  title: review.title ?? null,
  comment: review.comment ?? null,
  createdAt: review.createdAt,
  updatedAt: review.updatedAt,
  user: review.user
    ? {
        id: review.user.id,
        name: review.user.name,
      }
    : undefined,
  product: review.product
    ? {
        id: review.product.id,
        name: review.product.name,
        image_url: review.product.imageUrl ?? null,
        rating: review.product.ratingAverage ?? 0,
        rating_count: review.product.ratingCount ?? 0,
      }
    : undefined,
  order: review.order
    ? {
        id: review.order.id,
        createdAt: review.order.createdAt,
      }
    : undefined,
});

export const listProductReviews = async (req: Request, res: Response) => {
  try {
    const { productId } = req.params;

    if (!uuidRegex.test(productId)) {
      return res.status(400).json({ message: "Invalid product id" });
    }

    const reviews = await prisma.review.findMany({
      where: { productId },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return res.status(200).json({ reviews: reviews.map(mapReview) });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch reviews" });
  }
};

export const listMyReviews = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const reviews = await prisma.review.findMany({
      where: { userId },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
      orderBy: { updatedAt: "desc" },
    });

    return res.status(200).json({ reviews: reviews.map(mapReview) });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch your reviews" });
  }
};

export const listPendingReviews = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const orders = await prisma.order.findMany({
      where: { userId, status: OrderStatus.DELIVERED },
      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                imageUrl: true,
                ratingAverage: true,
                ratingCount: true,
              },
            },
          },
        },
        reviews: { select: { orderId: true, productId: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const pending = orders.flatMap((order: any) => {
      const reviewedKeys = new Set(order.reviews.map((review: any) => `${review.orderId}:${review.productId}`));

      return order.items
        .filter((item: any) => item.productId)
        .filter((item: any) => !reviewedKeys.has(`${order.id}:${item.productId}`))
        .map((item: any) => ({
          order_id: order.id,
          order_created_at: order.createdAt,
          product_id: item.productId,
          product_name: item.name,
          image_url: item.product?.imageUrl ?? null,
          quantity: item.quantity,
          rating: item.product?.ratingAverage ?? 0,
          rating_count: item.product?.ratingCount ?? 0,
        }));
    });

    return res.status(200).json({ items: pending });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch pending ratings" });
  }
};

export const createReview = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const { productId, orderId, rating, title, comment } = req.body;

    if (!productId || !orderId || rating === undefined) {
      return res.status(400).json({ message: "productId, orderId, and rating are required" });
    }
    if (!uuidRegex.test(String(productId)) || !uuidRegex.test(String(orderId))) {
      return res.status(400).json({ message: "Invalid productId or orderId" });
    }

    const ratingValue = Number(rating);
    if (!Number.isInteger(ratingValue) || ratingValue < 1 || ratingValue > 5) {
      return res.status(400).json({ message: "Rating must be an integer between 1 and 5" });
    }

    const [product, order, existingReview] = await Promise.all([
      prisma.product.findUnique({ where: { id: String(productId) } }),
      prisma.order.findFirst({
        where: {
          id: String(orderId),
          userId,
          status: OrderStatus.DELIVERED,
          items: { some: { productId: String(productId) } },
        },
        select: { id: true },
      }),
      prisma.review.findUnique({
        where: {
          userId_productId_orderId: {
            userId,
            productId: String(productId),
            orderId: String(orderId),
          },
        },
      }),
    ]);

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }
    if (!order) {
      return res.status(400).json({ message: "You can only review delivered products you purchased" });
    }
    if (existingReview) {
      return res.status(409).json({ message: "You have already reviewed this product for this order" });
    }

    const review = await prisma.review.create({
      data: {
        userId,
        productId: String(productId),
        orderId: String(orderId),
        rating: ratingValue,
        title: normalizeText(title),
        comment: normalizeText(comment),
      },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
    });

    await recomputeProductRating(String(productId));

    const hydratedReview = await prisma.review.findUnique({
      where: { id: review.id },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
    });

    return res.status(201).json({
      message: "Review created successfully",
      review: hydratedReview ? mapReview(hydratedReview) : mapReview(review),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to create review" });
  }
};

export const updateReview = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const { id } = req.params;
    const { rating, title, comment } = req.body;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({ message: "Invalid review id" });
    }
    if (rating === undefined) {
      return res.status(400).json({ message: "rating is required" });
    }

    const ratingValue = Number(rating);
    if (!Number.isInteger(ratingValue) || ratingValue < 1 || ratingValue > 5) {
      return res.status(400).json({ message: "Rating must be an integer between 1 and 5" });
    }

    const existingReview = await prisma.review.findFirst({
      where: { id, userId },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
    });

    if (!existingReview) {
      return res.status(404).json({ message: "Review not found" });
    }

    const review = await prisma.review.update({
      where: { id },
      data: {
        rating: ratingValue,
        title: normalizeText(title),
        comment: normalizeText(comment),
      },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
    });

    await recomputeProductRating(existingReview.product.id);

    const hydratedReview = await prisma.review.findUnique({
      where: { id: review.id },
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
    });

    return res.status(200).json({
      message: "Review updated successfully",
      review: hydratedReview ? mapReview(hydratedReview) : mapReview(review),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to update review" });
  }
};

export const listAdminReviews = async (_req: Request, res: Response) => {
  try {
    const reviews = await prisma.review.findMany({
      include: {
        user: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, imageUrl: true, ratingAverage: true, ratingCount: true } },
        order: { select: { id: true, createdAt: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return res.status(200).json({ reviews: reviews.map(mapReview) });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch reviews" });
  }
};
