import type { Request, Response } from "express";
import type { z } from "zod";
import createHttpError from "http-errors";
import { prisma } from "../../utils/prisma";
import type { Prisma } from "../../generated/prisma/client";
import { ImageStorageError, uploadImage } from "../../utils/storage/image-storage";
import {
	SECTION_SCHEMAS,
	SETTING_KEYS,
	SETTING_SCHEMAS,
	collectImageUrls,
	faqSchema,
	isSettingKey,
	pageCreateSchema,
	pageUpdateSchema,
	reorderSchema,
	visibilitySchema,
} from "./content.schemas";
import { PREVIEW_TTL_SECONDS, audit, changedFields, clearContentCache, signPreviewToken } from "./content.service";

// Admin-only (routes apply authenticate + ADMIN role; deletes also need a re-auth grant).
// Saving changes the draft; publish copies it to the published copy the storefront reads.
// Every change is written to ContentAuditLog in the same transaction.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actorOf = (req: Request) => ({ id: req.user!.id, email: req.user!.email });

const notFound = () => new createHttpError.NotFound("Not found");

const idParam = (req: Request) => {
	const id = String(req.params.id || "");
	if (!UUID.test(id)) throw notFound();
	return id;
};

/** Validates a body; on failure responds 400 with each field's message (no internals). */
const parse = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
	const result = schema.safeParse(body);
	if (!result.success) {
		const fields: Record<string, string> = {};
		for (const issue of result.error.issues) {
			const path = issue.path.join(".") || "_";
			fields[path] ??= issue.message;
		}
		throw Object.assign(new createHttpError.BadRequest("Please check the highlighted fields."), { fields });
	}
	return result.data;
};

/** Every image in the content must have been uploaded through our image service. */
const assertUploadedImages = async (value: unknown) => {
	const urls = [...new Set(collectImageUrls(value))];
	if (urls.length === 0) return;
	const known = await prisma.storedImage.count({ where: { url: { in: urls } } });
	if (known !== urls.length) {
		throw Object.assign(new createHttpError.BadRequest("Please check the highlighted fields."), {
			fields: { _: "Upload images through the content manager." },
		});
	}
};

const sendError = (res: Response, error: unknown) => {
	if (createHttpError.isHttpError(error)) {
		return res.status(error.statusCode).json({
			success: false,
			message: error.message,
			...((error as any).fields ? { fields: (error as any).fields } : {}),
		});
	}
	if (error instanceof ImageStorageError) {
		return res.status(error.status).json({ success: false, message: error.message });
	}
	throw error; // unexpected: the global handler logs it and answers with a generic 500
};

/** Wraps a handler so expected errors become clean 4xx responses. */
const handle =
	(fn: (req: Request, res: Response) => Promise<unknown>) =>
	async (req: Request, res: Response) => {
		try {
			await fn(req, res);
		} catch (error) {
			sendError(res, error);
		}
	};

const changed = () => clearContentCache();

const isDuplicate = (error: unknown) => (error as { code?: string })?.code === "P2002";

// ---- Site settings ---------------------------------------------------------------------------

export const listSettings = handle(async (_req, res) => {
	const rows = await prisma.siteSetting.findMany();
	const byKey = new Map(rows.map((row) => [row.key, row]));
	res.json({
		success: true,
		data: SETTING_KEYS.map((key) => {
			const row = byKey.get(key);
			return {
				key,
				draft: row?.draft ?? null,
				published: row?.published ?? null,
				publishedAt: row?.publishedAt ?? null,
				updatedAt: row?.updatedAt ?? null,
				hasUnpublishedChanges: Boolean(row) && JSON.stringify(row!.draft) !== JSON.stringify(row!.published),
			};
		}),
	});
});

const settingKeyParam = (req: Request) => {
	const key = String(req.params.key || "");
	if (!isSettingKey(key)) throw notFound();
	return key;
};

export const saveSettingDraft = handle(async (req, res) => {
	const key = settingKeyParam(req);
	const value = parse(SETTING_SCHEMAS[key], req.body?.value);
	await assertUploadedImages(value);
	const actor = actorOf(req);
	const row = await prisma.$transaction(async (tx) => {
		const before = await tx.siteSetting.findUnique({ where: { key } });
		const saved = await tx.siteSetting.upsert({
			where: { key },
			create: { key, draft: value as Prisma.InputJsonValue, updatedById: actor.id },
			update: { draft: value as Prisma.InputJsonValue, updatedById: actor.id },
		});
		await audit(tx, actor, "SAVE_DRAFT", "SiteSetting", key, {
			changes: changedFields((before?.draft as Record<string, unknown>) ?? null, value as Record<string, unknown>),
		});
		return saved;
	});
	res.json({ success: true, data: { key, draft: row.draft, updatedAt: row.updatedAt } });
});

export const publishSetting = handle(async (req, res) => {
	const key = settingKeyParam(req);
	const actor = actorOf(req);
	const row = await prisma.$transaction(async (tx) => {
		const current = await tx.siteSetting.findUnique({ where: { key } });
		if (!current) throw notFound();
		const published = await tx.siteSetting.update({
			where: { key },
			data: { published: current.draft as Prisma.InputJsonValue, publishedAt: new Date(), updatedById: actor.id },
		});
		await audit(tx, actor, "PUBLISH", "SiteSetting", key);
		return published;
	});
	changed();
	res.json({ success: true, data: { key, publishedAt: row.publishedAt } });
});

// ---- Pages -----------------------------------------------------------------------------------

const pageSummary = (page: {
	id: string;
	slug: string;
	title: string;
	body: string;
	publishedTitle: string | null;
	publishedBody: string | null;
	status: string;
	publishedAt: Date | null;
	updatedAt: Date;
}) => ({
	id: page.id,
	slug: page.slug,
	title: page.title,
	status: page.status,
	publishedAt: page.publishedAt,
	updatedAt: page.updatedAt,
	hasUnpublishedChanges: page.title !== page.publishedTitle || page.body !== page.publishedBody,
});

export const listPages = handle(async (_req, res) => {
	const pages = await prisma.contentPage.findMany({ orderBy: { slug: "asc" } });
	res.json({ success: true, data: pages.map(pageSummary) });
});

export const getPage = handle(async (req, res) => {
	const page = await prisma.contentPage.findUnique({ where: { id: idParam(req) } });
	if (!page) throw notFound();
	res.json({ success: true, data: { ...pageSummary(page), body: page.body, publishedBody: page.publishedBody } });
});

export const createPage = handle(async (req, res) => {
	const input = parse(pageCreateSchema, req.body);
	await assertUploadedImages(input.body);
	const actor = actorOf(req);
	try {
		const page = await prisma.$transaction(async (tx) => {
			const created = await tx.contentPage.create({ data: { ...input, updatedById: actor.id } });
			await audit(tx, actor, "CREATE", "ContentPage", created.id, { slug: created.slug, title: created.title });
			return created;
		});
		res.status(201).json({ success: true, data: pageSummary(page) });
	} catch (error) {
		if (isDuplicate(error)) throw new createHttpError.Conflict("That page address is already used.");
		throw error;
	}
});

export const updatePage = handle(async (req, res) => {
	const id = idParam(req);
	const input = parse(pageUpdateSchema, req.body);
	await assertUploadedImages(input.body);
	const actor = actorOf(req);
	const page = await prisma.$transaction(async (tx) => {
		const before = await tx.contentPage.findUnique({ where: { id } });
		if (!before) throw notFound();
		const updated = await tx.contentPage.update({ where: { id }, data: { ...input, updatedById: actor.id } });
		await audit(tx, actor, "SAVE_DRAFT", "ContentPage", id, { changes: changedFields(before, input) });
		return updated;
	});
	res.json({ success: true, data: pageSummary(page) });
});

export const publishPage = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	const page = await prisma.$transaction(async (tx) => {
		const current = await tx.contentPage.findUnique({ where: { id } });
		if (!current) throw notFound();
		const updated = await tx.contentPage.update({
			where: { id },
			data: {
				publishedTitle: current.title,
				publishedBody: current.body,
				status: "PUBLISHED",
				publishedAt: new Date(),
				updatedById: actor.id,
			},
		});
		await audit(tx, actor, "PUBLISH", "ContentPage", id, { slug: current.slug });
		return updated;
	});
	changed();
	res.json({ success: true, data: pageSummary(page) });
});

export const unpublishPage = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	const page = await prisma.$transaction(async (tx) => {
		const current = await tx.contentPage.findUnique({ where: { id } });
		if (!current) throw notFound();
		const updated = await tx.contentPage.update({
			where: { id },
			data: { publishedTitle: null, publishedBody: null, status: "DRAFT", publishedAt: null, updatedById: actor.id },
		});
		await audit(tx, actor, "UNPUBLISH", "ContentPage", id, { slug: current.slug });
		return updated;
	});
	changed();
	res.json({ success: true, data: pageSummary(page) });
});

export const deletePage = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	await prisma.$transaction(async (tx) => {
		const current = await tx.contentPage.findUnique({ where: { id } });
		if (!current) throw notFound();
		await tx.contentPage.delete({ where: { id } });
		await audit(tx, actor, "DELETE", "ContentPage", id, { slug: current.slug, title: current.title });
	});
	changed();
	res.json({ success: true });
});

// ---- FAQ -------------------------------------------------------------------------------------

const faqView = (item: {
	id: string;
	question: string;
	answer: string;
	publishedQuestion: string | null;
	publishedAnswer: string | null;
	order: number;
	status: string;
	publishedAt: Date | null;
	updatedAt: Date;
}) => ({
	...item,
	hasUnpublishedChanges: item.question !== item.publishedQuestion || item.answer !== item.publishedAnswer,
});

export const listFaqs = handle(async (_req, res) => {
	const items = await prisma.faqItem.findMany({ orderBy: [{ order: "asc" }, { createdAt: "asc" }] });
	res.json({ success: true, data: items.map(faqView) });
});

export const createFaq = handle(async (req, res) => {
	const input = parse(faqSchema, req.body);
	await assertUploadedImages(input.answer);
	const actor = actorOf(req);
	const item = await prisma.$transaction(async (tx) => {
		const last = await tx.faqItem.aggregate({ _max: { order: true } });
		const created = await tx.faqItem.create({
			data: { ...input, order: (last._max.order ?? -1) + 1, updatedById: actor.id },
		});
		await audit(tx, actor, "CREATE", "FaqItem", created.id, { question: created.question });
		return created;
	});
	res.status(201).json({ success: true, data: faqView(item) });
});

export const updateFaq = handle(async (req, res) => {
	const id = idParam(req);
	const input = parse(faqSchema, req.body);
	await assertUploadedImages(input.answer);
	const actor = actorOf(req);
	const item = await prisma.$transaction(async (tx) => {
		const before = await tx.faqItem.findUnique({ where: { id } });
		if (!before) throw notFound();
		const updated = await tx.faqItem.update({ where: { id }, data: { ...input, updatedById: actor.id } });
		await audit(tx, actor, "SAVE_DRAFT", "FaqItem", id, { changes: changedFields(before, input) });
		return updated;
	});
	res.json({ success: true, data: faqView(item) });
});

export const publishFaq = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	const item = await prisma.$transaction(async (tx) => {
		const current = await tx.faqItem.findUnique({ where: { id } });
		if (!current) throw notFound();
		const updated = await tx.faqItem.update({
			where: { id },
			data: {
				publishedQuestion: current.question,
				publishedAnswer: current.answer,
				status: "PUBLISHED",
				publishedAt: new Date(),
				updatedById: actor.id,
			},
		});
		await audit(tx, actor, "PUBLISH", "FaqItem", id);
		return updated;
	});
	changed();
	res.json({ success: true, data: faqView(item) });
});

export const unpublishFaq = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	const item = await prisma.$transaction(async (tx) => {
		const current = await tx.faqItem.findUnique({ where: { id } });
		if (!current) throw notFound();
		const updated = await tx.faqItem.update({
			where: { id },
			data: { publishedQuestion: null, publishedAnswer: null, status: "DRAFT", publishedAt: null, updatedById: actor.id },
		});
		await audit(tx, actor, "UNPUBLISH", "FaqItem", id);
		return updated;
	});
	changed();
	res.json({ success: true, data: faqView(item) });
});

export const deleteFaq = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	await prisma.$transaction(async (tx) => {
		const current = await tx.faqItem.findUnique({ where: { id } });
		if (!current) throw notFound();
		await tx.faqItem.delete({ where: { id } });
		await audit(tx, actor, "DELETE", "FaqItem", id, { question: current.question });
	});
	changed();
	res.json({ success: true });
});

/** The ids must be exactly the full current list, in the new order. */
const applyOrder = async (
	tx: Prisma.TransactionClient,
	model: "faqItem" | "homeSection",
	ids: string[],
) => {
	const delegate = tx[model] as unknown as {
		findMany: (args: object) => Promise<Array<{ id: string }>>;
		update: (args: object) => Promise<unknown>;
	};
	const existing = await delegate.findMany({ select: { id: true } });
	const known = new Set(existing.map((row) => row.id));
	if (new Set(ids).size !== ids.length || ids.length !== known.size || ids.some((id) => !known.has(id))) {
		throw new createHttpError.BadRequest("The list has changed. Please reload and try again.");
	}
	for (const [order, id] of ids.entries()) {
		await delegate.update({ where: { id }, data: { order } });
	}
};

export const reorderFaqs = handle(async (req, res) => {
	const { ids } = parse(reorderSchema, req.body);
	const actor = actorOf(req);
	await prisma.$transaction(async (tx) => {
		await applyOrder(tx, "faqItem", ids);
		await audit(tx, actor, "REORDER", "FaqItem", "*", { ids });
	});
	changed();
	res.json({ success: true });
});

// ---- Homepage sections -----------------------------------------------------------------------

const sectionView = (section: {
	id: string;
	type: keyof typeof SECTION_SCHEMAS;
	order: number;
	visible: boolean;
	config: unknown;
	publishedConfig: unknown;
	status: string;
	publishedAt: Date | null;
	updatedAt: Date;
}) => ({
	...section,
	hasUnpublishedChanges: JSON.stringify(section.config) !== JSON.stringify(section.publishedConfig),
});

export const listSections = handle(async (_req, res) => {
	const sections = await prisma.homeSection.findMany({ orderBy: { order: "asc" } });
	res.json({ success: true, data: sections.map(sectionView) });
});

export const saveSectionDraft = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	const existing = await prisma.homeSection.findUnique({ where: { id } });
	if (!existing) throw notFound();
	const config = parse(SECTION_SCHEMAS[existing.type], req.body?.config);
	await assertUploadedImages(config);
	const section = await prisma.$transaction(async (tx) => {
		const updated = await tx.homeSection.update({
			where: { id },
			data: { config: config as Prisma.InputJsonValue, updatedById: actor.id },
		});
		await audit(tx, actor, "SAVE_DRAFT", "HomeSection", id, {
			type: existing.type,
			changes: changedFields(existing.config as Record<string, unknown>, config as Record<string, unknown>),
		});
		return updated;
	});
	res.json({ success: true, data: sectionView(section) });
});

export const publishSection = handle(async (req, res) => {
	const id = idParam(req);
	const actor = actorOf(req);
	const section = await prisma.$transaction(async (tx) => {
		const current = await tx.homeSection.findUnique({ where: { id } });
		if (!current) throw notFound();
		const updated = await tx.homeSection.update({
			where: { id },
			data: {
				publishedConfig: current.config as Prisma.InputJsonValue,
				status: "PUBLISHED",
				publishedAt: new Date(),
				updatedById: actor.id,
			},
		});
		await audit(tx, actor, "PUBLISH", "HomeSection", id, { type: current.type });
		return updated;
	});
	changed();
	res.json({ success: true, data: sectionView(section) });
});

export const setSectionVisibility = handle(async (req, res) => {
	const id = idParam(req);
	const { visible } = parse(visibilitySchema, req.body);
	const actor = actorOf(req);
	const section = await prisma.$transaction(async (tx) => {
		const current = await tx.homeSection.findUnique({ where: { id } });
		if (!current) throw notFound();
		const updated = await tx.homeSection.update({ where: { id }, data: { visible, updatedById: actor.id } });
		await audit(tx, actor, visible ? "SHOW" : "HIDE", "HomeSection", id, { type: current.type });
		return updated;
	});
	changed();
	res.json({ success: true, data: sectionView(section) });
});

export const reorderSections = handle(async (req, res) => {
	const { ids } = parse(reorderSchema, req.body);
	const actor = actorOf(req);
	await prisma.$transaction(async (tx) => {
		await applyOrder(tx, "homeSection", ids);
		await audit(tx, actor, "REORDER", "HomeSection", "*", { ids });
	});
	changed();
	res.json({ success: true });
});

// ---- Images, preview and audit ---------------------------------------------------------------

export const uploadContentImage = handle(async (req, res) => {
	if (!req.file) throw new createHttpError.BadRequest("Choose an image to upload.");
	const image = await uploadImage(req.file, "content");
	res.status(201).json({ success: true, data: { url: image.url } });
});

export const createPreviewToken = handle(async (req, res) => {
	if (!req.user?.sid) throw new createHttpError.Unauthorized("Please sign in again.");
	res.json({ success: true, data: { token: signPreviewToken(req.user.id, req.user.sid), expiresIn: PREVIEW_TTL_SECONDS } });
});

export const listAudit = handle(async (req, res) => {
	const page = Math.max(1, Math.min(1000, Number.parseInt(String(req.query.page ?? "1"), 10) || 1));
	const entityType = typeof req.query.entityType === "string" ? req.query.entityType.slice(0, 40) : undefined;
	const entityId = typeof req.query.entityId === "string" ? req.query.entityId.slice(0, 80) : undefined;
	const where = { ...(entityType ? { entityType } : {}), ...(entityId ? { entityId } : {}) };
	const pageSize = 50;
	const [items, total] = await Promise.all([
		prisma.contentAuditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
		prisma.contentAuditLog.count({ where }),
	]);
	res.json({ success: true, data: { items, total, page, pageSize } });
});
