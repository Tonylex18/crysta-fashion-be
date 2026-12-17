import "dotenv/config";
import { afterAll, describe, expect, it } from "vitest";

import { prisma } from "../../utils/prisma";
import { DEFAULT_FAQS, DEFAULT_PAGES, DEFAULT_SECTIONS, DEFAULT_SETTINGS } from "./content.defaults";
import { formatSeedReport, seedContent } from "./content.seed";

// Everything runs inside one transaction that is always rolled back, so the database's real
// content is never changed by this test.
class Rollback extends Error {}

const inRolledBackTransaction = async (body: (tx: Parameters<typeof seedContent>[0]) => Promise<void>) => {
	try {
		await prisma.$transaction(
			async (tx) => {
				await body(tx);
				throw new Rollback();
			},
			{ timeout: 30_000 },
		);
	} catch (error) {
		if (!(error instanceof Rollback)) throw error;
	}
};

afterAll(async () => {
	await prisma.$disconnect();
});

describe("content seed", () => {
	it("adds the defaults once, keeps admin edits on a re-run, and adds nothing twice", async () => {
		await inRolledBackTransaction(async (tx) => {
			// Start from empty content tables (inside the transaction only).
			await tx.siteSetting.deleteMany();
			await tx.homeSection.deleteMany();
			await tx.contentPage.deleteMany();
			await tx.faqItem.deleteMany();

			const first = await seedContent(tx);
			const expectedCount =
				Object.keys(DEFAULT_SETTINGS).length + DEFAULT_SECTIONS.length + DEFAULT_PAGES.length + 1; /* FAQ group */
			expect(first.added).toHaveLength(expectedCount);
			expect(first.unchanged).toHaveLength(0);

			// Policies are drafts only; today's storefront content is published.
			const pages = await tx.contentPage.findMany();
			expect(pages.every((page) => page.status === "DRAFT" && page.publishedBody === null)).toBe(true);
			expect(await tx.faqItem.count({ where: { status: "PUBLISHED" } })).toBe(DEFAULT_FAQS.length);
			const footer = await tx.siteSetting.findUniqueOrThrow({ where: { key: "footer" } });
			expect((footer.published as any).copyright).toContain("{year}");
			const banner = await tx.homeSection.findUniqueOrThrow({ where: { type: "BANNER" } });
			expect(JSON.stringify(banner.publishedConfig)).not.toMatch(/Repair Services/);

			// Admin edits: a setting (draft only), an FAQ question, a section, a page; one FAQ deleted.
			await tx.siteSetting.update({
				where: { key: "store" },
				data: { draft: { ...(DEFAULT_SETTINGS.store as object), name: "Edited store" } },
			});
			const faqs = await tx.faqItem.findMany({ orderBy: { order: "asc" } });
			await tx.faqItem.update({ where: { id: faqs[0].id }, data: { question: "Edited question?" } });
			await tx.faqItem.delete({ where: { id: faqs[1].id } });
			await tx.homeSection.update({ where: { type: "HERO" }, data: { visible: false, order: 42 } });
			await tx.contentPage.update({ where: { slug: "terms" }, data: { body: "<p>Edited terms.</p>" } });
			const before = {
				settings: await tx.siteSetting.findMany({ orderBy: { key: "asc" } }),
				sections: await tx.homeSection.findMany({ orderBy: { type: "asc" } }),
				pages: await tx.contentPage.findMany({ orderBy: { slug: "asc" } }),
				faqs: await tx.faqItem.findMany({ orderBy: { id: "asc" } }),
			};

			const second = await seedContent(tx);
			expect(second.added).toHaveLength(0);
			expect(second.unchanged).toHaveLength(expectedCount);
			expect(formatSeedReport(second)).toMatch(/^Nothing to add: all default content already exists\. Nothing was changed\./);

			// Nothing changed at all, including the edits and the deleted FAQ staying deleted.
			expect(await tx.siteSetting.findMany({ orderBy: { key: "asc" } })).toEqual(before.settings);
			expect(await tx.homeSection.findMany({ orderBy: { type: "asc" } })).toEqual(before.sections);
			expect(await tx.contentPage.findMany({ orderBy: { slug: "asc" } })).toEqual(before.pages);
			expect(await tx.faqItem.findMany({ orderBy: { id: "asc" } })).toEqual(before.faqs);
			expect((before.settings.find((row) => row.key === "store")!.draft as any).name).toBe("Edited store");
		});
	});

	it("fills in only what is missing", async () => {
		await inRolledBackTransaction(async (tx) => {
			await seedContent(tx);
			await tx.siteSetting.delete({ where: { key: "announcement" } });
			const report = await seedContent(tx);
			expect(report.added).toEqual(['setting "announcement" (published)']);
			expect(formatSeedReport(report)).toMatch(/^Added 1:/);
		});
	});

	it("lays out a fresh homepage in the designed order, and adds a new section after the existing ones", async () => {
		await inRolledBackTransaction(async (tx) => {
			await tx.homeSection.deleteMany();
			await seedContent(tx);
			const fresh = await tx.homeSection.findMany({ orderBy: { order: "asc" }, select: { type: true, order: true } });
			expect(fresh.map((s) => s.type)).toEqual(DEFAULT_SECTIONS.map((s) => s.type));
			expect(fresh.map((s) => s.order)).toEqual(DEFAULT_SECTIONS.map((_, i) => i));

			// An existing homepage the admin rearranged, from before the section types existed.
			await tx.homeSection.deleteMany({ where: { type: { in: ["RECOMMENDED", "BASED_ON_SEARCH"] } } });
			await tx.homeSection.update({ where: { type: "BRAND_STORY" }, data: { order: 50 } });
			const before = await tx.homeSection.findMany({ orderBy: { type: "asc" }, select: { type: true, order: true } });

			const report = await seedContent(tx);
			expect(report.added).toEqual(["homepage section RECOMMENDED (published)", "homepage section BASED_ON_SEARCH (published)"]);
			const after = await tx.homeSection.findMany({ orderBy: { order: "asc" }, select: { type: true, order: true } });
			expect(after.slice(-2)).toEqual([{ type: "RECOMMENDED", order: 51 }, { type: "BASED_ON_SEARCH", order: 52 }]);
			expect(new Set(after.map((s) => s.order)).size).toBe(after.length); // no two share an order
			for (const row of before) expect(after).toContainEqual(row); // existing ones untouched
		});
	});
});
