import type { Request, Response } from "express";
import { prisma } from "../../utils/prisma";
import { pageSlug } from "./content.schemas";
import { PREVIEW_HEADER, PUBLIC_CACHE_SECONDS, cached, wantsPreview } from "./content.service";

// Public, read-only. Without a preview token only published copies are returned, from a short
// in-memory cache, with Cache-Control so browsers and CDNs can cache briefly too. With a valid
// preview token the drafts are returned, uncached and marked no-store.

const loadSettings = async (preview: boolean) => {
	const rows = await prisma.siteSetting.findMany();
	const settings: Record<string, unknown> = {};
	for (const row of rows) {
		const value = preview ? row.draft : row.published;
		if (value !== null && value !== undefined) settings[row.key] = value;
	}
	return settings;
};

const loadFaqs = async (preview: boolean) => {
	const items = await prisma.faqItem.findMany({
		where: preview ? {} : { status: "PUBLISHED" },
		orderBy: [{ order: "asc" }, { createdAt: "asc" }],
	});
	return items.map((item) => ({
		id: item.id,
		question: preview ? item.question : item.publishedQuestion,
		answer: preview ? item.answer : item.publishedAnswer,
	}));
};

const loadSections = async (preview: boolean) => {
	const sections = await prisma.homeSection.findMany({
		where: preview ? { visible: true } : { visible: true, status: "PUBLISHED" },
		orderBy: { order: "asc" },
	});
	return sections.map((section) => ({ type: section.type, config: preview ? section.config : section.publishedConfig }));
};

const loadPage = async (slug: string, preview: boolean) => {
	const page = await prisma.contentPage.findUnique({ where: { slug } });
	if (!page) return null;
	if (preview) return { slug: page.slug, title: page.title, body: page.body, updatedAt: page.updatedAt };
	if (page.status !== "PUBLISHED" || page.publishedTitle === null || page.publishedBody === null) return null;
	return { slug: page.slug, title: page.publishedTitle, body: page.publishedBody, updatedAt: page.publishedAt };
};

const respond = async <T>(req: Request, res: Response, cacheKey: string, load: (preview: boolean) => Promise<T>) => {
	res.vary(PREVIEW_HEADER);
	if (await wantsPreview(req)) {
		res.set("Cache-Control", "private, no-store");
		return { preview: true, data: await load(true) };
	}
	res.set("Cache-Control", `public, max-age=${PUBLIC_CACHE_SECONDS}`);
	return { preview: false, data: await cached(cacheKey, () => load(false)) };
};

export const getSettings = async (req: Request, res: Response) => {
	const { preview, data } = await respond(req, res, "settings", loadSettings);
	res.json({ success: true, preview, data });
};

export const getFaqs = async (req: Request, res: Response) => {
	const { preview, data } = await respond(req, res, "faqs", loadFaqs);
	res.json({ success: true, preview, data });
};

export const getHomeSections = async (req: Request, res: Response) => {
	const { preview, data } = await respond(req, res, "home-sections", loadSections);
	res.json({ success: true, preview, data });
};

export const getPage = async (req: Request, res: Response) => {
	const slug = pageSlug.safeParse(req.params.slug);
	if (!slug.success) return res.status(404).json({ success: false, message: "Page not found" });
	const { preview, data } = await respond(req, res, `page:${slug.data}`, (isPreview) => loadPage(slug.data, isPreview));
	if (!data) {
		res.set("Cache-Control", "no-store");
		return res.status(404).json({ success: false, message: "Page not found" });
	}
	res.json({ success: true, preview, data });
};
