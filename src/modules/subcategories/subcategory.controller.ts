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

const mapSubcategory = (category: any) => ({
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

// CREATE SUBCATEGORY
export const createSubcategory = async (req: Request, res: Response) => {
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
        message: "Subcategory name is required",
      });
    }

    if (!parent_id || parent_id === "null" || parent_id === "") {
      return res.status(400).json({
        success: false,
        message: "parent_id is required for subcategory",
      });
    }

    if (!uuidRegex.test(parent_id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid parent category ID format",
      });
    }

    const parentCategory = await prisma.category.findUnique({
      where: { id: parent_id },
    });

    if (!parentCategory || parentCategory.parentId) {
      return res.status(404).json({
        success: false,
        message: "Parent category not found",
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
        message: "Subcategory with this name or slug already exists",
      });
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
        parentId: parent_id,
        isActive: parsedIsActive,
        sortOrder: parsedSortOrder,
        metaTitle: metaTitle?.trim(),
        metaDescription: metaDescription?.trim(),
      },
      include: { parent: true },
    }));

    return res.status(201).json({
      success: true,
      message: "Subcategory created successfully",
      data: mapSubcategory(category),
    });
  } catch (error: any) {
    if (error instanceof ImageStorageError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error("Error creating subcategory:", error);
    if (error.code === "P2002") {
      return res.status(409).json({
        success: false,
        message: "Subcategory with this name or slug already exists",
      });
    }
    return res.status(500).json({
      success: false,
      message: "An error occurred while creating the subcategory",
      error: error.message,
    });
  }
};

// GET ALL SUBCATEGORIES
export const getAllSubcategories = async (req: Request, res: Response) => {
  try {
    const {
      page = 1,
      limit = 50,
      sort = "sortOrder name",
      isActive = "all",
      parent_id,
      search,
      includeProductCount = "false",
    } = req.query;

    const where: any = { parentId: { not: null } };

    // Only admins may list hidden subcategories; everyone else always gets active ones.
    if (!isAdminRequest(req)) {
      where.isActive = true;
    } else if (isActive !== "all") {
      where.isActive = isActive === "true";
    }

    if (parent_id) {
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
        ...mapSubcategory(category),
        ...(includeCounts ? { productCount: category._count?.products ?? 0 } : {}),
      })),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalSubcategories: total,
        limit: limitNum,
        hasNextPage: pageNum < Math.ceil(total / limitNum),
        hasPrevPage: pageNum > 1,
      },
    });
  } catch (error: any) {
    console.error("Get all subcategories error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch subcategories",
      error: error.message,
    });
  }
};

// DELETE SUBCATEGORY
export const deleteSubcategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!uuidRegex.test(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subcategory ID format",
      });
    }

    const category = await prisma.category.findUnique({ where: { id } });
    if (!category || !category.parentId) {
      return res.status(404).json({
        success: false,
        message: "Subcategory not found",
      });
    }

    await prisma.category.delete({ where: { id } });
    await deleteImagesByUrl([category.imageUrl]);

    return res.status(200).json({
      success: true,
      message: "Subcategory deleted successfully",
    });
  } catch (error: any) {
    console.error("Delete subcategory error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete subcategory",
      error: error.message,
    });
  }
};
