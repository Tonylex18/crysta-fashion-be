import type { SectionType, SettingKey } from "./content.schemas";

// The storefront's current text, used to seed the content manager (npm run seed:content).
// The storefront keeps its own copy as a fallback for when the API is unreachable.
// Empty image URLs mean "use the storefront's built-in image".

export const DEFAULT_SETTINGS: Record<SettingKey, unknown> = {
	store: {
		name: "enewa_collection",
		tagline: "Premium clothing care and timeless fashion, crafted with sustainability and style in mind.",
		logoUrl: "",
		faviconUrl: "",
	},
	contact: {
		email: "",
		// The contact page lists UK numbers, which aren't valid Nigerian mobiles: set these in the admin.
		phone: "",
		whatsapp: "",
		address: "",
		hours: "Monday - Saturday, 9:00 AM to 6:00 PM",
	},
	announcement: { enabled: false, text: "", linkLabel: "", linkUrl: "" },
	notices: {
		delivery:
			"Delivery pricing is calculated from your selected state during checkout. The delivery fee is shown before payment.",
		returns:
			"Contact support with your order details as soon as possible so the team can confirm whether a return or refund applies.",
	},
	footer: {
		blurb: "Premium clothing care and timeless fashion, crafted with sustainability and style in mind.",
		columns: [
			{
				title: "Customer Support",
				links: [
					{ label: "Contact Us", url: "/contact" },
					{ label: "FAQs", url: "/faq" },
					{ label: "Shipping Policy", url: "/pages/shipping-policy" },
					{ label: "Returns Policy", url: "/pages/returns-policy" },
					{ label: "Track Order", url: "/dashboard" },
				],
			},
			{
				title: "Company",
				links: [
					{ label: "About Us", url: "/about" },
					{ label: "Privacy Policy", url: "/pages/privacy-policy" },
					{ label: "Terms of Service", url: "/pages/terms" },
				],
			},
		],
		newsletterHeading: "Join the enewa_collection Club",
		newsletterText: "Get exclusive offers, style tips, and early access to new collections",
		// Was a fixed "2025"; the storefront now fills in the current year.
		copyright: "© {year} enewa_collection. All rights reserved. Crafted with care for a sustainable future.",
	},
	// The footer icons all pointed to "#"; they stay hidden until real profile links are added.
	social: { links: [] },
	faqPage: {
		eyebrow: "FAQ",
		heading: "Straight answers for shopping, checkout, delivery, and support.",
		intro:
			"This page covers the common questions customers ask before ordering and after payment, with practical answers that reduce friction.",
	},
	aboutPage: {
		eyebrow: "About enewa_collection",
		heading: "A modern fashion storefront built around clarity, speed, and trust.",
		intro:
			"enewa_collection brings curated fashion, simple checkout, and reliable delivery into one clean shopping experience. The focus is straightforward: quality products, clear pricing, and a store customers can return to without friction.",
		highlightsTitle: "What matters here",
		highlights: [
			{ title: "Curated products", text: "Focused collections instead of noisy catalog clutter." },
			{ title: "Smooth ordering", text: "Checkout designed to keep customers moving without confusion." },
			{ title: "Reliable fulfilment", text: "Transparent order states and shipping visibility." },
		],
		cards: [
			{ title: "Purpose", text: "Make product discovery and purchase feel fast, clean, and dependable." },
			{ title: "Approach", text: "Blend practical commerce flows with a visual language that feels deliberate." },
			{ title: "Promise", text: "Keep improving the experience from browsing to delivery and after-sales support." },
		],
	},
};

/** In display order. */
export const DEFAULT_SECTIONS: Array<{ type: SectionType; config: unknown }> = [
	{
		type: "HERO",
		config: {
			slides: [
				{
					eyebrow: "Fresh arrivals",
					title: "Elevated essentials for every day",
					accent: "New-season fashion, styled with confidence.",
					description: "Discover standout pieces curated for work, weekends, and everything between.",
					ctaLabel: "Shop Collection",
					ctaLink: "/products",
					imageUrl: "",
				},
				{
					eyebrow: "Member savings",
					title: "Smart deals on premium looks",
					accent: "Save more on the styles you actually want.",
					description: "From timeless staples to statement picks, unlock better value across the catalogue.",
					ctaLabel: "Browse Deals",
					ctaLink: "/products?q=deal",
					imageUrl: "",
				},
				{
					eyebrow: "Brand story",
					title: "Built for modern shoppers",
					accent: "Style, trust, and smooth delivery in one store.",
					description: "Shop pieces designed to move fast, wear well, and keep your wardrobe current.",
					ctaLabel: "About enewa_collection",
					ctaLink: "/about",
					imageUrl: "",
				},
			],
		},
	},
	{
		type: "FEATURES",
		config: {
			items: [
				{ label: "Online Order", imageUrl: "" },
				{ label: "Save Money", imageUrl: "" },
				{ label: "Happy Sell", imageUrl: "" },
				{ label: "24/7 Support", imageUrl: "" },
			],
		},
	},
	{
		type: "RECOMMENDED",
		config: { eyebrow: "Picked for you", heading: "Recommended for you", intro: "", fallbackHeading: "Popular picks" },
	},
	{
		type: "TOP_RATED",
		config: {
			eyebrow: "Customer favourites",
			heading: "Top Rated Products",
			intro: "The highest-rated pieces customers keep coming back for.",
		},
	},
	{ type: "PRODUCTS", config: { eyebrow: "", heading: "Featured Products", intro: "" } },
	{ type: "FLASH_SALE", config: {} },
	{ type: "BASED_ON_SEARCH", config: { eyebrow: "", heading: "Based on your search", intro: "" } },
	{ type: "NEW_ARRIVALS", config: { eyebrow: "Fresh picks", heading: "New Arrivals", intro: "" } },
	{
		// Was "Repair Services" / "Up to 70% Off – All t-Shirts & Accessories", which didn't match
		// any real service or offer. Neutral copy until the team sets a real campaign.
		type: "BANNER",
		config: {
			eyebrow: "New season edit",
			heading: "Timeless pieces, ready to wear",
			highlight: "",
			ctaLabel: "Explore More",
			ctaLink: "/products",
			imageUrl: "",
		},
	},
	{
		type: "COLLECTIONS",
		config: {
			heading: "Our Collections",
			intro: "Explore our diverse range of styles for every occasion",
			items: [
				{ name: "Wireless Collection", description: "Explore our wireless headphones and earbuds for ultimate freedom.", imageUrl: "", link: "/products" },
				{ name: "Studio Collection", description: "Professional studio headphones for creators and audiophiles.", imageUrl: "", link: "/products" },
				{ name: "Gaming Collection", description: "Headsets and accessories for immersive gaming experiences.", imageUrl: "", link: "/products" },
				{ name: "Bluetooth Collection", description: "Compact Bluetooth devices for music on the go.", imageUrl: "", link: "/products" },
			],
		},
	},
	{
		type: "BRAND_STORY",
		config: {
			heading: "Fashion That Cares",
			intro:
				"At enewa_collection, we believe that style and sustainability go hand in hand. Every garment is a testament to our commitment to quality, ethics, and the environment.",
			imageUrl: "",
			points: [
				{ title: "Sustainable Sourcing", description: "We partner with ethical suppliers who share our commitment to environmental responsibility" },
				{ title: "Eco-Friendly Materials", description: "All our fabrics are sourced from sustainable and renewable resources" },
				{ title: "Ethical Production", description: "Fair wages and safe working conditions for everyone in our supply chain" },
				{ title: "Quality Guaranteed", description: "Every piece is crafted to last, reducing waste and promoting conscious consumption" },
			],
			ctaLabel: "Learn More About Us",
			ctaLink: "/about",
		},
	},
];

export const DEFAULT_FAQS: Array<{ question: string; answer: string }> = [
	{
		question: "How do I place an order?",
		answer:
			"<p>Browse products, choose your preferred size and color where available, add the item to your cart, then complete checkout with your delivery details and payment.</p>",
	},
	{
		question: "Can I track my order status after payment?",
		answer:
			"<p>Yes. After checkout, your order status is stored in your account and can be reviewed from your dashboard as it moves from processing to delivery.</p>",
	},
	{
		question: "Do you deliver nationwide?",
		answer:
			"<p>Delivery pricing is calculated from your selected state during checkout. If your location is supported, the available delivery option and fee will be shown before payment.</p>",
	},
	{
		question: "Can I change my order after paying?",
		answer:
			"<p>Contact support as soon as possible with your payment reference. Changes depend on whether the order has already entered processing or shipment.</p>",
	},
	{
		question: "What happens if an item has multiple sizes or colors?",
		answer:
			"<p>Your chosen item specification is captured with the order so the fulfilment team can see the selected size, color, quantity, and other item details before processing.</p>",
	},
	{
		question: "How do refunds or cancellations work?",
		answer:
			"<p>Cancelled orders and refunds are handled based on payment and fulfilment status. Reach support quickly with your order details so the team can confirm eligibility and next steps.</p>",
	},
];

const policyOutline = (sections: string[]) =>
	[
		"<p><strong>Draft – not published.</strong> Replace this outline with the final, NDPR-compliant text before publishing.</p>",
		...sections.map((heading) => `<h2>${heading}</h2><p>To be written.</p>`),
	].join("");

/** Policy pages are seeded as drafts only: the real wording must be written before launch. */
export const DEFAULT_PAGES: Array<{ slug: string; title: string; body: string }> = [
	{
		slug: "privacy-policy",
		title: "Privacy Policy",
		body: policyOutline([
			"Who we are",
			"What personal data we collect",
			"Why we use it and our lawful basis",
			"Who we share it with",
			"How long we keep it",
			"Your rights",
			"How to contact us",
		]),
	},
	{
		slug: "terms",
		title: "Terms of Service",
		body: policyOutline(["Using the store", "Orders and payment", "Pricing", "Delivery", "Returns and refunds", "Liability", "Contact"]),
	},
	{
		slug: "shipping-policy",
		title: "Shipping Policy",
		body: policyOutline(["Where we deliver", "Delivery fees", "Delivery times", "Tracking your order", "Failed or delayed deliveries"]),
	},
	{
		slug: "returns-policy",
		title: "Returns Policy",
		body: policyOutline(["What can be returned", "How to request a return", "Refunds", "Exchanges", "Damaged or wrong items"]),
	},
];
