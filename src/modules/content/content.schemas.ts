import { z } from "zod";
import { normalizeNigerianPhone, INVALID_PHONE_MESSAGE } from "../../utils/phone";
import { isContentImage, sanitizeRichText } from "./sanitize";

// Every field the content manager accepts, with length limits. Plain-text fields are stored as
// text and rendered as text (never as HTML); rich-text fields are sanitised by sanitizeRichText.

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** Plain text, trimmed, with a maximum length. Empty is allowed unless `required`. */
export const text = (max: number, required = false) => {
	const base = z
		.string()
		.trim()
		.max(max, `Must be ${max} characters or fewer`)
		.refine((value) => !CONTROL_CHARS.test(value), "Contains invalid characters");
	return required ? base.refine((value) => value.length > 0, "Required") : base;
};

/** Rich text: length-checked before and after sanitising. */
export const richText = (max: number, required = false) =>
	z
		.string()
		.max(max * 2, `Must be ${max} characters or fewer`)
		.transform((value) => sanitizeRichText(value))
		.refine((value) => value.length <= max, `Must be ${max} characters or fewer`)
		.refine((value) => !required || value.replace(/<[^>]*>/g, "").trim().length > 0, "Required");

/** An image uploaded through the admin (our Cloudinary account), or empty for the built-in default. */
export const imageUrl = z
	.string()
	.trim()
	.max(500)
	.refine((value) => value === "" || isContentImage(value), "Upload the image through the content manager");

const isSafeLink = (value: string) => {
	if (value === "") return true;
	if (value.startsWith("/")) return !value.startsWith("//") && !value.includes("\\");
	if (/^mailto:[^\s@]+@[^\s@]+$/i.test(value)) return true;
	if (/^tel:\+?[0-9 ()-]{5,20}$/i.test(value)) return true;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password;
	} catch {
		return false;
	}
};

/** A link: a site path (/products), an https URL, mailto: or tel:. Empty means no link. */
export const link = z.string().trim().max(500).refine(isSafeLink, "Use a site path (/page), an https:// link, mailto: or tel:");

const httpsUrl = z
	.string()
	.trim()
	.max(500)
	.refine((value) => {
		try {
			return new URL(value).protocol === "https:";
		} catch {
			return false;
		}
	}, "Use an https:// link");

const optionalPhone = z
	.string()
	.trim()
	.max(20)
	.transform((value, ctx) => {
		if (value === "") return "";
		const phone = normalizeNigerianPhone(value);
		if (!phone) {
			ctx.addIssue({ code: "custom", message: INVALID_PHONE_MESSAGE });
			return z.NEVER;
		}
		return phone;
	});

const titledText = z.object({ title: text(80, true), text: text(400) });

// ---- Site settings (one schema per key) -----------------------------------------------------

export const SETTING_SCHEMAS = {
	store: z.object({
		name: text(80, true),
		tagline: text(200),
		logoUrl: imageUrl,
		faviconUrl: imageUrl,
	}),
	contact: z.object({
		email: z.union([z.literal(""), z.string().trim().max(254).email("Enter a valid email")]),
		phone: optionalPhone,
		whatsapp: optionalPhone,
		address: text(300),
		hours: text(120),
	}),
	announcement: z.object({
		enabled: z.boolean(),
		text: text(160),
		linkLabel: text(40),
		linkUrl: link,
	}),
	notices: z.object({
		delivery: text(500),
		returns: text(500),
	}),
	footer: z.object({
		blurb: text(300),
		columns: z
			.array(z.object({ title: text(40, true), links: z.array(z.object({ label: text(40, true), url: link })).max(8) }))
			.max(4),
		newsletterHeading: text(60),
		newsletterText: text(200),
		/** "{year}" is replaced with the current year on the storefront. */
		copyright: text(200),
	}),
	social: z.object({
		links: z
			.array(z.object({ platform: z.enum(["facebook", "instagram", "x", "tiktok", "youtube", "whatsapp"]), url: httpsUrl }))
			.max(8),
	}),
	faqPage: z.object({
		eyebrow: text(40),
		heading: text(160, true),
		intro: text(400),
	}),
	aboutPage: z.object({
		eyebrow: text(40),
		heading: text(160, true),
		intro: text(1000),
		highlightsTitle: text(60),
		highlights: z.array(titledText).max(6),
		cards: z.array(titledText).max(6),
	}),
} as const;

export type SettingKey = keyof typeof SETTING_SCHEMAS;
export const SETTING_KEYS = Object.keys(SETTING_SCHEMAS) as SettingKey[];
export const isSettingKey = (value: string): value is SettingKey => Object.prototype.hasOwnProperty.call(SETTING_SCHEMAS, value);

// ---- Homepage sections (one config schema per type) -----------------------------------------

const sectionHeading = z.object({ eyebrow: text(60), heading: text(120), intro: text(300) });

export const SECTION_SCHEMAS = {
	HERO: z.object({
		slides: z
			.array(
				z.object({
					eyebrow: text(60),
					title: text(120, true),
					accent: text(160),
					description: text(300),
					ctaLabel: text(40),
					ctaLink: link,
					imageUrl,
				}),
			)
			.min(1, "Add at least one slide")
			.max(6),
	}),
	FEATURES: z.object({ items: z.array(z.object({ label: text(40, true), imageUrl })).max(8) }),
	TOP_RATED: sectionHeading,
	PRODUCTS: sectionHeading,
	FLASH_SALE: z.object({}),
	NEW_ARRIVALS: sectionHeading,
	// Shown only to shoppers with search or category history (and consent); hidden otherwise.
	BASED_ON_SEARCH: sectionHeading,
	// Personalised with consent and history; otherwise the same slider titled fallbackHeading
	// ("Popular picks"), built from featured and top-rated products with no personal data.
	RECOMMENDED: sectionHeading.extend({ fallbackHeading: text(120, true) }),
	BANNER: z.object({
		eyebrow: text(60),
		heading: text(120, true),
		highlight: text(60),
		ctaLabel: text(40),
		ctaLink: link,
		imageUrl,
	}),
	COLLECTIONS: z.object({
		heading: text(120),
		intro: text(300),
		items: z.array(z.object({ name: text(60, true), description: text(200), imageUrl, link })).max(8),
	}),
	BRAND_STORY: z.object({
		heading: text(120, true),
		intro: text(500),
		imageUrl,
		points: z.array(z.object({ title: text(60, true), description: text(200) })).max(6),
		ctaLabel: text(40),
		ctaLink: link,
	}),
} as const;

export type SectionType = keyof typeof SECTION_SCHEMAS;

// ---- Pages and FAQ ---------------------------------------------------------------------------

export const pageSlug = z
	.string()
	.trim()
	.min(2)
	.max(80)
	.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers and hyphens");

export const pageCreateSchema = z.object({
	slug: pageSlug,
	title: text(160, true),
	body: richText(100_000),
});

export const pageUpdateSchema = z.object({
	title: text(160, true),
	body: richText(100_000),
});

export const faqSchema = z.object({
	question: text(200, true),
	answer: richText(5_000, true),
});

export const reorderSchema = z.object({
	ids: z.array(z.string().uuid()).min(1).max(200),
});

export const visibilitySchema = z.object({ visible: z.boolean() });

/** Every Cloudinary URL anywhere in a value (to check each was uploaded through us). */
export const collectImageUrls = (value: unknown, found: string[] = []): string[] => {
	if (typeof value === "string") {
		if (value.startsWith("https://res.cloudinary.com/")) found.push(value);
		for (const match of value.matchAll(/src="(https:\/\/res\.cloudinary\.com\/[^"]+)"/g)) found.push(match[1]);
	} else if (Array.isArray(value)) {
		value.forEach((item) => collectImageUrls(item, found));
	} else if (value && typeof value === "object") {
		Object.values(value).forEach((item) => collectImageUrls(item, found));
	}
	return found;
};
