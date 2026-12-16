import { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { isAdminRequest } from "../../shared/middleware/optional-authenticate";
import { deleteImagesByUrl, ImageStorageError, uploadImages, withUploadCleanup } from "../../utils/storage/image-storage";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const slugify = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

const parseBoolean = (value: any) => value === true || value === "true";

const parseNumber = (value: any, fallback = 0) => {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const mapParent = (parent: any) =>
  parent
    ? {
        _id: parent.id,
        id: parent.id,
        name: parent.name,
        slug: parent.slug,
      }
    : null;

const mapCategory = (category: any) => ({
  _id: category.id,
  id: category.id,
  name: category.name,
  slug: category.slug,
  description: category.description ?? undefined,
  image_url: category.imageUrl ?? undefined,
  parent_id: category.parent ? mapParent(category.parent) : category.parentId ?? null,
  isActive: category.isActive,
  sortOrder: category.sortOrder,
  metaTitle: category.metaTitle ?? undefined,
  metaDescription: category.metaDescription ?? undefined,
  createdAt: category.createdAt,
  updatedAt: category.updatedAt,
});

// 1. CREATE CATEGORY
export const createCategory = async (req: Request, res: Response) => {
  try {
    const {
      name,
      description,
      image_url,
      parent_id,
      isActive,
      sortOrder,
      metaTitle,
      metaDescription,
    } = req.body;

    const imageFile = (req as any).file;

    if (!name || name.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: "Category name is required",
      });
    }

    const slug = slugify(name);

    const existCategory = await prisma.category.findFirst({
      where: {
        OR: [{ name: name.trim() }, { slug }],
      },
    });

    if (existCategory) {
      return res.status(409).json({
        success: false,
        message: "Category with this name or slug already exists",
      });
    }

    let resolvedParentId: string | null = null;
    if (parent_id && parent_id !== "null" && parent_id !== "") {
      if (!uuidRegex.test(parent_id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid parent category ID format",
        });
      }

      const parentCategory = await prisma.category.findUnique({
        where: { id: parent_id },
      });

      if (!parentCategory) {
        return res.status(404).json({
          success: false,
          message: "Parent category not found",
        });
      }

      resolvedParentId = parent_id;
    }

    const parsedIsActive = isActive === undefined ? true : parseBoolean(isActive);
    const parsedSortOrder = Math.max(0, Math.round(parseNumber(sortOrder, 0)));

    let imageUrl: string | undefined = undefined;
    const uploaded = imageFile ? await uploadImages([imageFile], "categories") : [];
    if (uploaded.length > 0) {
      imageUrl = uploaded[0].url;
    } else if (image_url && typeof image_url === "string") {
      imageUrl = image_url.trim();
    }

    const category = await withUploadCleanup(uploaded, () => prisma.category.create({
      data: {
        name: name.trim(),
        slug,
        description: description?.trim(),
        imageUrl,
        parentId: resolvedParentId,
        isActive: parsedIsActive,
        sortOrder: parsedSortOrder,
        metaTitle: metaTitle?.trim(),
        metaDescription: metaDescription?.trim(),
      },
      include: {
        parent: true,
      },
    }));

    return res.status(201).json({
      success: true,
      message: "Category created successfully",
      data: mapCategory(category),
    });
  } catch (error: any) {
    if (error instanceof ImageStorageError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error("Error creating category:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        success: false,
        message: "Category with this name or slug already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "An error occurred while creating the category",
      error: error.message,
    });
  }
};

// 2. GET ALL CATEGORIES
export const getAllCategories = async (req: Request, res: Response) => {
  try {
    const {
      page = 1,
      limit = 20,
      sort = "sortOrder name",
      isActive = "all",
      parent_id,
      search,
      includeProductCount = "false",
    } = req.query;

    const where: any = {};

    // Only admins may list hidden categories; everyone else always gets active ones.
    if (!isAdminRequest(req)) {
      where.isActive = true;
    } else if (isActive !== "all") {
      where.isActive = isActive === "true";
    }

    if (parent_id === "null" || parent_id === "top") {
      where.parentId = null;
    } else if (parent_id) {
      where.parentId = parent_id;
    }

    if (search && typeof search === "string" && search.trim()) {
      const query = search.trim();
      where.OR = [
        { name: { contains: query, mode: "insensitive" } },
        { description: { contains: query, mode: "insensitive" } },
        { slug: { contains: query, mode: "insensitive" } },
      ];
    }

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    const sortFields = typeof sort === "string" ? sort.split(" ").filter(Boolean) : [];
    const allowedSort = new Set(["sortOrder", "name", "createdAt", "updatedAt"]);
    const orderBy =
      sortFields.length > 0
        ? sortFields
            .map((field) => {
              const direction = field.startsWith("-") ? "desc" : "asc";
              const key = field.replace(/^-/, "");
              if (!allowedSort.has(key)) return null;
              return { [key]: direction } as any;
            })
            .filter(Boolean)
        : [{ sortOrder: "asc" }, { name: "asc" }];

    if (orderBy.length === 0) {
      orderBy.push({ sortOrder: "asc" }, { name: "asc" });
    }

    const includeCounts = includeProductCount === "true";

    const [categories, total] = await Promise.all([
      prisma.category.findMany({
        where,
        include: {
          parent: true,
          ...(includeCounts ? { _count: { select: { products: true } } } : {}),
        },
        orderBy: orderBy as any,
        skip,
        take: limitNum,
      }),
      prisma.category.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: categories.map((category: any) => ({
        ...mapCategory(category),
        ...(includeCounts ? { productCount: category._count?.products ?? 0 } : {}),
      })),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalCategories: total,
        limit: limitNum,
        hasNextPage: pageNum < Math.ceil(total / limitNum),
        hasPrevPage: pageNum > 1,
      },
    });
  } catch (error: any) {
    console.error("Get all categories error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch categories",
      error: error.message,
    });
  }
};

// 3. GET CATEGORY BY ID OR SLUG
export const getCategoryById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { includeProducts = "false", includeSubcategories = "true" } = req.query;

    const includeChildren = includeSubcategories === "true";

    const category = uuidRegex.test(id)
      ? await prisma.category.findUnique({
          where: { id },
          include: {
            parent: true,
            ...(includeChildren ? { children: true } : {}),
          },
        })
      : await prisma.category.findFirst({
          where: { slug: id },
          include: {
            parent: true,
            ...(includeChildren ? { children: true } : {}),
          },
        });

    if (!category) {
      return res.status(404).json({
        success: false,
        message: "Category not found",
      });
    }

    const productCount = await prisma.product.count({
      where: { categoryId: category.id },
    });

    let products: any[] = [];
    if (includeProducts === "true") {
      products = await prisma.product.findMany({
        where: { categoryId: category.id, isActive: true },
        select: {
          id: true,
          name: true,
          slug: true,
          price: true,
          priceKobo: true,
          imageUrl: true,
          stock: true,
        },
        take: 10,
      });
      products = products.map((product) => ({
        _id: product.id,
        id: product.id,
        name: product.name,
        slug: product.slug,
        price: product.price ?? undefined,
        price_kobo: product.priceKobo ?? undefined,
        image_url: product.imageUrl ?? undefined,
        stock: product.stock,
      }));
    }

    const responseCategory: any = {
      ...mapCategory(category),
      productCount,
    };

    if (includeChildren) {
      responseCategory.subcategories = (category.children || []).map((child: any) => mapCategory(child));
    }

    if (includeProducts === "true") {
      responseCategory.products = products;
    }

    return res.status(200).json({
      success: true,
      data: responseCategory,
    });
  } catch (error: any) {
    console.error("Get category error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch category",
      error: error.message,
    });
  }
};

// 4. UPDATE CATEGORY
export const updateCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updateData = { ...req.body } as any;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID format",
      });
    }

    if (updateData.parent_id !== undefined) {
      const parentValue = updateData.parent_id;

      if (parentValue && parentValue !== "null" && !uuidRegex.test(parentValue)) {
        return res.status(400).json({
          success: false,
          message: "Invalid parent category ID format",
        });
      }

      if (parentValue === id) {
        return res.status(400).json({
          success: false,
          message: "Category cannot be its own parent",
        });
      }

      if (parentValue && parentValue !== "null") {
        const parentCategory = await prisma.category.findUnique({
          where: { id: parentValue },
        });
        if (!parentCategory) {
          return res.status(404).json({
            success: false,
            message: "Parent category not found",
          });
        }
      }
    }

    const existingCategory = await prisma.category.findUnique({ where: { id } });
    if (!existingCategory) {
      return res.status(404).json({
        success: false,
        message: "Category not found",
      });
    }

    const data: any = {};

    if (updateData.name !== undefined) {
      data.name = String(updateData.name).trim();
    }

    if (updateData.description !== undefined) {
      data.description = updateData.description ? String(updateData.description).trim() : null;
    }

    if (updateData.image_url !== undefined) {
      data.imageUrl = updateData.image_url ? String(updateData.image_url).trim() : null;
    }

    if (updateData.parent_id !== undefined) {
      data.parentId = updateData.parent_id === "null" || updateData.parent_id === "" ? null : updateData.parent_id;
    }

    if (updateData.isActive !== undefined) {
      data.isActive = parseBoolean(updateData.isActive);
    }

    if (updateData.sortOrder !== undefined) {
      data.sortOrder = Math.max(0, Math.round(parseNumber(updateData.sortOrder, existingCategory.sortOrder)));
    }

    if (updateData.metaTitle !== undefined) {
      data.metaTitle = updateData.metaTitle ? String(updateData.metaTitle).trim() : null;
    }

    if (updateData.metaDescription !== undefined) {
      data.metaDescription = updateData.metaDescription ? String(updateData.metaDescription).trim() : null;
    }

    const category = await prisma.category.update({
      where: { id },
      data,
      include: { parent: true },
    });
    if (existingCategory.imageUrl && category.imageUrl !== existingCategory.imageUrl) {
      await deleteImagesByUrl([existingCategory.imageUrl]);
    }

    return res.status(200).json({
      success: true,
      message: "Category updated successfully",
      data: mapCategory(category),
    });
  } catch (error: any) {
    console.error("Update category error:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        success: false,
        message: "Category with this name already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update category",
      error: error.message,
    });
  }
};

// 5. DELETE CATEGORY
export const deleteCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID format",
      });
    }

    const category = await prisma.category.findUnique({
      where: { id },
      include: { parent: true },
    });

    if (!category) {
      return res.status(404).json({
        success: false,
        message: "Category not found",
      });
    }

    const [productCount, subcategoryCount] = await Promise.all([
      prisma.product.count({ where: { categoryId: id } }),
      prisma.category.count({ where: { parentId: id } }),
    ]);

    if (productCount > 0 || subcategoryCount > 0) {
      await prisma.$transaction(async (tx: any) => {
        await tx.product.updateMany({
          where: { categoryId: id },
          data: { categoryId: null },
        });

        await tx.category.updateMany({
          where: { parentId: id },
          data: { parentId: null },
        });
      });
    }

    await prisma.category.delete({ where: { id } });
    await deleteImagesByUrl([category.imageUrl]);

    return res.status(200).json({
      success: true,
      message:
        productCount > 0 || subcategoryCount > 0
          ? "Category deleted successfully. Related products were detached and subcategories promoted."
          : "Category deleted successfully",
      data: mapCategory(category),
      productCount,
      subcategoryCount,
    });
  } catch (error: any) {
    console.error("Delete category error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete category",
      error: error.message,
    });
  }
};

// 6. DEACTIVATE CATEGORY
export const deactivateCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID format",
      });
    }

    const category = await prisma.category.update({
      where: { id },
      data: { isActive: false },
      include: { parent: true },
    });

    return res.status(200).json({
      success: true,
      message: "Category deactivated successfully",
      data: mapCategory(category),
    });
  } catch (error: any) {
    console.error("Deactivate category error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to deactivate category",
      error: error.message,
    });
  }
};

// 7. ACTIVATE CATEGORY
export const activateCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID format",
      });
    }

    const category = await prisma.category.update({
      where: { id },
      data: { isActive: true },
      include: { parent: true },
    });

    return res.status(200).json({
      success: true,
      message: "Category activated successfully",
      data: mapCategory(category),
    });
  } catch (error: any) {
    console.error("Activate category error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to activate category",
      error: error.message,
    });
  }
};

// 8. GET TOP-LEVEL CATEGORIES
export const getTopLevelCategories = async (req: Request, res: Response) => {
  try {
    const { includeSubcategories = "true", includeProductCount = "false" } = req.query;

    const includeChildren = includeSubcategories === "true";
    const includeCounts = includeProductCount === "true";

    const categories = await prisma.category.findMany({
      where: { parentId: null, isActive: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: {
        ...(includeChildren
          ? {
              children: {
                where: { isActive: true },
                orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
              },
            }
          : {}),
        ...(includeCounts ? { _count: { select: { products: true } } } : {}),
      },
    });

    return res.status(200).json({
      success: true,
      count: categories.length,
      data: categories.map((category: any) => ({
        ...mapCategory(category),
        ...(includeChildren
          ? {
              subcategories: (category.children || []).map((child: any) => mapCategory(child)),
            }
          : {}),
        ...(includeCounts ? { productCount: category._count?.products ?? 0 } : {}),
      })),
    });
  } catch (error: any) {
    console.error("Get top-level categories error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch top-level categories",
      error: error.message,
    });
  }
};

// 9. GET CATEGORY TREE
export const getCategoryTree = async (req: Request, res: Response) => {
  try {
    const { includeInactive = "false" } = req.query;

    const includeAll = includeInactive === "true";

    const categories = await prisma.category.findMany({
      where: includeAll ? {} : { isActive: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });

    const categoryIds = categories.map((category: any) => category.id);

    const productCounts = await prisma.product.groupBy({
      by: ["categoryId"],
      _count: { _all: true },
      where: {
        categoryId: { in: categoryIds },
      },
    });

    const countMap = new Map<string, number>();
    for (const entry of productCounts) {
      if (entry.categoryId) {
        countMap.set(entry.categoryId, entry._count._all);
      }
    }

    const byParent = new Map<string | null, any[]>();
    categories.forEach((category: any) => {
      const key = category.parentId ?? null;
      if (!byParent.has(key)) {
        byParent.set(key, []);
      }
      byParent.get(key)!.push(category);
    });

    const buildTree = (parentId: string | null): any[] => {
      const nodes = byParent.get(parentId) || [];
      return nodes.map((category: any) => {
        const children = buildTree(category.id);
        return {
          ...mapCategory(category),
          productCount: countMap.get(category.id) || 0,
          ...(children.length > 0 ? { children } : {}),
        };
      });
    };

    const tree = buildTree(null);

    return res.status(200).json({
      success: true,
      data: tree,
    });
  } catch (error: any) {
    console.error("Get category tree error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch category tree",
      error: error.message,
    });
  }
};

// 10. REORDER CATEGORIES
export const reorderCategories = async (req: Request, res: Response) => {
  try {
    const { categories } = req.body;

    if (!Array.isArray(categories) || categories.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Categories array is required",
      });
    }

    const isValid = categories.every(
      (item: any) => item._id && typeof item.sortOrder === "number"
    );

    if (!isValid) {
      return res.status(400).json({
        success: false,
        message: "Each category must have _id and sortOrder",
      });
    }

    const updates = categories.map((item: any) =>
      prisma.category.update({
        where: { id: item._id },
        data: { sortOrder: Math.max(0, Math.round(item.sortOrder)) },
      })
    );

    await prisma.$transaction(updates);

    return res.status(200).json({
      success: true,
      message: "Categories reordered successfully",
    });
  } catch (error: any) {
    console.error("Reorder categories error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reorder categories",
      error: error.message,
    });
  }
};

// 11. GET CATEGORY STATISTICS
export const getCategoryStats = async (_req: Request, res: Response) => {
  try {
    const [
      totalCategories,
      activeCategories,
      inactiveCategories,
      topLevelCategories,
      categoriesWithProductsGroup,
    ] = await Promise.all([
      prisma.category.count(),
      prisma.category.count({ where: { isActive: true } }),
      prisma.category.count({ where: { isActive: false } }),
      prisma.category.count({ where: { parentId: null, isActive: true } }),
      prisma.product.groupBy({
        by: ["categoryId"],
        _count: { _all: true },
        where: { categoryId: { not: null } },
      }),
    ]);

    const categoriesWithProducts = categoriesWithProductsGroup.length;

    return res.status(200).json({
      success: true,
      data: {
        totalCategories,
        activeCategories,
        inactiveCategories,
        topLevelCategories,
        categoriesWithProducts,
        emptyCategories: totalCategories - categoriesWithProducts,
      },
    });
  } catch (error: any) {
    console.error("Get category stats error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch category statistics",
      error: error.message,
    });
  }
};

// 12. MOVE CATEGORY
export const moveCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { newParentId } = req.body;

    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID format",
      });
    }

    if (newParentId && newParentId !== "null" && !uuidRegex.test(newParentId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid parent category ID format",
      });
    }

    if (newParentId === id) {
      return res.status(400).json({
        success: false,
        message: "Category cannot be its own parent",
      });
    }

    if (newParentId && newParentId !== "null") {
      const parentCategory = await prisma.category.findUnique({
        where: { id: newParentId },
      });
      if (!parentCategory) {
        return res.status(404).json({
          success: false,
          message: "Parent category not found",
        });
      }
    }

    const category = await prisma.category.update({
      where: { id },
      data: { parentId: newParentId === "null" ? null : newParentId },
      include: { parent: true },
    });

    return res.status(200).json({
      success: true,
      message: "Category moved successfully",
      data: mapCategory(category),
    });
  } catch (error: any) {
    console.error("Move category error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to move category",
      error: error.message,
    });
  }
};

export const categoryController = {
  createCategory,
  getAllCategories,
  getCategoryById,
  updateCategory,
  deleteCategory,
  deactivateCategory,
  activateCategory,
  getTopLevelCategories,
  getCategoryTree,
  getCategoryStats,
};
