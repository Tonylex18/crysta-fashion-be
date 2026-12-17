import sanitizeHtml from "sanitize-html";
import { ENV } from "../../config/env";

// Rich text from the admin editor is cleaned here, on the server, before it is stored. Only the
// tags and attributes below survive; scripts, styles, event handlers, iframes and inline CSS
// are dropped. The storefront sanitises again before rendering (defence in depth).

/**
 * Content images only: uploaded through the content manager to our Cloudinary account, i.e.
 * https://res.cloudinary.com/<our cloud>/image/upload/[v123/]crysta/content/... Product and category
 * images are rejected, so deleting a product can never break a page that reused its image.
 */
export const isContentImage = (value: unknown): value is string => {
	if (typeof value !== "string") return false;
	const cloud = ENV.CLOUDINARY_CLOUD_NAME;
	if (!cloud) return false;
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" &&
			url.hostname === "res.cloudinary.com" &&
			url.pathname.startsWith(`/${cloud}/image/upload/`) &&
			/^\/[^/]+\/image\/upload\/(?:v[0-9]+\/)?crysta\/content\/[^/]+$/.test(url.pathname) &&
			!url.username &&
			!url.password
		);
	} catch {
		return false;
	}
};

const RICH_TEXT_OPTIONS: sanitizeHtml.IOptions = {
	allowedTags: ["p", "br", "strong", "b", "em", "i", "u", "s", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "a", "hr", "img"],
	allowedAttributes: {
		a: ["href", "target", "rel"],
		img: ["src", "alt", "width", "height"],
	},
	// Relative links (/products) are allowed; absolute ones must use one of these schemes.
	allowedSchemes: ["https", "mailto", "tel"],
	allowedSchemesByTag: { img: ["https"] },
	allowProtocolRelative: false,
	disallowedTagsMode: "discard",
	transformTags: {
		a: (_tagName, attribs) => {
			const opensNewTab = attribs.target === "_blank";
			return {
				tagName: "a",
				attribs: {
					...(attribs.href ? { href: attribs.href } : {}),
					...(opensNewTab ? { target: "_blank", rel: "noopener noreferrer nofollow" } : {}),
				},
			};
		},
	},
	// Images must come from our own Cloudinary account (uploaded through the admin).
	exclusiveFilter: (frame) => frame.tag === "img" && !isContentImage(frame.attribs.src),
};

export const sanitizeRichText = (html: string) => sanitizeHtml(html, RICH_TEXT_OPTIONS).trim();

