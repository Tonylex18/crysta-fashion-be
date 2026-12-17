import type { Prisma } from "../../generated/prisma/client";
import { DEFAULT_FAQS, DEFAULT_PAGES, DEFAULT_SECTIONS, DEFAULT_SETTINGS } from "./content.defaults";
import { SECTION_SCHEMAS, SETTING_SCHEMAS, faqSchema, pageCreateSchema, type SettingKey } from "./content.schemas";
import { audit } from "./content.service";

// Seeds the content manager with the storefront's current text. Safe to run any number of times:
// it only ADDS what is missing and never updates or deletes an existing row, so anything edited
// in the admin (published or still a draft) is left exactly as it is.
//   - settings: added per key if that key has no row
//   - homepage sections: added per type if that type has no row
//   - pages: added per slug if that slug has no row (policies as drafts only)
//   - FAQs: added only when there are no FAQ items at all, so an FAQ whose question was edited
//     isn't added again, and deleting one FAQ doesn't bring it back
// Every default is validated with the same schemas the admin uses.

type Db = Prisma.TransactionClient;

export type SeedReport = { added: string[]; unchanged: string[] };

const SEED_ACTOR = { id: null, email: "seed" };

export const seedContent = async (db: Db, now = new Date()): Promise<SeedReport> => {
	const report: SeedReport = { added: [], unchanged: [] };

	for (const [key, value] of Object.entries(DEFAULT_SETTINGS) as Array<[SettingKey, unknown]>) {
		const data = SETTING_SCHEMAS[key].parse(value) as Prisma.InputJsonValue;
		const { count } = await db.siteSetting.createMany({
			data: [{ key, draft: data, published: data, publishedAt: now }],
			skipDuplicates: true,
		});
		if (count) {
			await audit(db, SEED_ACTOR, "SEED", "SiteSetting", key);
			report.added.push(`setting "${key}" (published)`);
		} else {
			report.unchanged.push(`setting "${key}"`);
		}
	}

	// An empty table gets the designed layout (order = position in DEFAULT_SECTIONS). Sections added
	// later to a table that already has some (e.g. a new section type) go after the existing ones,
	// so no two share an order and the admin's arrangement is left as it is.
	const hasSections = (await db.homeSection.count()) > 0;
	let nextOrder = ((await db.homeSection.aggregate({ _max: { order: true } }))._max.order ?? -1) + 1;
	for (const [index, section] of DEFAULT_SECTIONS.entries()) {
		const order = hasSections ? nextOrder : index;
		const config = SECTION_SCHEMAS[section.type].parse(section.config) as Prisma.InputJsonValue;
		const { count } = await db.homeSection.createMany({
			data: [{ type: section.type, order, config, publishedConfig: config, status: "PUBLISHED", publishedAt: now }],
			skipDuplicates: true,
		});
		if (count) {
			if (hasSections) nextOrder += 1;
			const row = await db.homeSection.findUniqueOrThrow({ where: { type: section.type }, select: { id: true } });
			await audit(db, SEED_ACTOR, "SEED", "HomeSection", row.id, { type: section.type });
			report.added.push(`homepage section ${section.type} (published)`);
		} else {
			report.unchanged.push(`homepage section ${section.type}`);
		}
	}

	for (const page of DEFAULT_PAGES) {
		const input = pageCreateSchema.parse(page);
		const { count } = await db.contentPage.createMany({ data: [{ ...input, status: "DRAFT" }], skipDuplicates: true });
		if (count) {
			const row = await db.contentPage.findUniqueOrThrow({ where: { slug: input.slug }, select: { id: true } });
			await audit(db, SEED_ACTOR, "SEED", "ContentPage", row.id, { slug: input.slug });
			report.added.push(`page "${input.slug}" (draft, not published)`);
		} else {
			report.unchanged.push(`page "${input.slug}"`);
		}
	}

	const existingFaqs = await db.faqItem.count();
	if (existingFaqs === 0) {
		for (const [order, faq] of DEFAULT_FAQS.entries()) {
			const input = faqSchema.parse(faq);
			const row = await db.faqItem.create({
				data: {
					...input,
					publishedQuestion: input.question,
					publishedAnswer: input.answer,
					order,
					status: "PUBLISHED",
					publishedAt: now,
				},
			});
			await audit(db, SEED_ACTOR, "SEED", "FaqItem", row.id, { question: input.question });
		}
		report.added.push(`${DEFAULT_FAQS.length} FAQ items (published)`);
	} else {
		report.unchanged.push(`FAQ (${existingFaqs} item${existingFaqs === 1 ? "" : "s"} already there)`);
	}

	return report;
};

export const formatSeedReport = (report: SeedReport) => {
	const lines: string[] = [];
	if (report.added.length === 0) {
		lines.push("Nothing to add: all default content already exists. Nothing was changed.");
	} else {
		lines.push(`Added ${report.added.length}:`, ...report.added.map((item) => `  + ${item}`));
	}
	if (report.unchanged.length > 0) {
		lines.push(`Already there, left unchanged (${report.unchanged.length}):`, ...report.unchanged.map((item) => `  = ${item}`));
	}
	return lines.join("\n");
};
