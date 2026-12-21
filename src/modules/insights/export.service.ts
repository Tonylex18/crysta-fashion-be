import PDFDocument from "pdfkit";
import writeExcelFile, { type Cell, type Row } from "write-excel-file/node";
import type { ExportOrder, getOverview, OverviewRange } from "./overview.service";

// The dashboard export: the overview of a date range (same figures as the dashboard) plus the
// orders placed in it, as an Excel workbook or a PDF. No customer details are included.

type Overview = Awaited<ReturnType<typeof getOverview>>;
export type ExportReport = { overview: Overview; orders: ExportOrder[]; truncated: boolean; generatedAt: Date };
export type ExportFormat = "xlsx" | "pdf";

export const STORE_NAME = "enewa_collection";
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

export const CONTENT_TYPES: Record<ExportFormat, string> = {
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pdf: "application/pdf",
};

// --- Text ---------------------------------------------------------------------------------

/**
 * Text a spreadsheet could take for a formula (starting with = + - @, or a tab, CR or LF) gets a
 * leading apostrophe, so it is shown as text and never run. Product and category names are typed
 * by admins, and the file may be re-saved as CSV and opened elsewhere.
 */
export const safeText = (value: string) => (/^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value);

const STATUS_LABELS: Record<string, string> = {
	PENDING_FULFILLMENT: "Pending",
	PROCESSING: "Processing",
	SHIPPED: "Shipped",
	DELIVERED: "Delivered",
	CANCELLED: "Cancelled",
};
const PAYMENT_LABELS: Record<string, string> = {
	SUCCESS: "Paid",
	PENDING: "Awaiting payment",
	FAILED: "Payment failed",
	ABANDONED: "Payment abandoned",
	REFUND_PENDING: "Refund pending",
	REFUNDED: "Refunded",
	REFUND_FAILED: "Refund failed",
};
export const statusLabel = (status: string) => STATUS_LABELS[status] ?? status.toLowerCase().replace(/_/g, " ");
export const paymentLabel = (status: string | null) => (status ? (PAYMENT_LABELS[status] ?? status) : "No payment");
/** "#1A2B3C4D", as on the admin order pages. */
export const orderNumber = (id: string) => `#${id.slice(-8).toUpperCase()}`;

// --- Dates and amounts --------------------------------------------------------------------

/** A Date whose UTC fields read as Lagos wall-clock time (spreadsheets have no time zones). */
const lagosWallClock = (date: Date) => new Date(date.getTime() + LAGOS_OFFSET_MS);
/** "2026-12-21 14:05" in Lagos time. */
export const lagosDateTime = (date: Date) => lagosWallClock(date).toISOString().slice(0, 16).replace("T", " ");
const dayDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** "21 Dec 2026". */
const dayLabel = (day: string) => dayDate(day).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const periodLabel = ({ from, to }: OverviewRange) => (from === to ? dayLabel(from) : `${dayLabel(from)} - ${dayLabel(to)}`);
const naira = (kobo: number) => kobo / 100;
const grouped = new Intl.NumberFormat("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat("en-NG");
/** "NGN 12,345.00": the PDF's built-in fonts have no naira sign. */
const ngn = (kobo: number) => `NGN ${grouped.format(naira(kobo))}`;
const changeText = (pct: number | null) => (pct === null ? "n/a" : `${pct > 0 ? "+" : ""}${pct}%`);

/** enewa_collection-sales-2026-11-22-to-2026-12-21.xlsx (one day: ...-sales-2026-12-21.xlsx). */
export const exportFileName = ({ from, to }: OverviewRange, format: ExportFormat) =>
	`${STORE_NAME}-sales-${from === to ? from : `${from}-to-${to}`}.${format}`;

const NOTES = [
	"Sales are paid orders that weren't cancelled. Revenue is their grand total (items + delivery - discounts) minus successful refunds.",
	"Days are Lagos days (UTC+1). Item sales are price x quantity, before discounts and delivery.",
	"Orders list every order placed in the period, paid or not. Customer details are left out on purpose.",
];

// --- Excel --------------------------------------------------------------------------------

const MONEY = '"₦"#,##0.00';
const bold = (value: string): Cell => ({ value: safeText(value), fontWeight: "bold" });
const text = (value: string): Cell => ({ value: safeText(value), type: String });
const money = (kobo: number): Cell => ({ value: naira(kobo), type: Number, format: MONEY });
const num = (value: number): Cell => ({ value, type: Number, format: "#,##0" });
const header = (...titles: string[]): Row => titles.map(bold);

export const buildXlsx = async (report: ExportReport): Promise<Buffer> => {
	const { overview, orders, truncated, generatedAt } = report;
	const { kpis } = overview;
	const kpiRow = (label: string, kpi: { value: number; previous: number; changePct: number | null }, cell: (value: number) => Cell): Row => [
		text(label),
		cell(kpi.value),
		cell(kpi.previous),
		kpi.changePct === null ? text("n/a") : { value: kpi.changePct / 100, type: Number, format: "0.0%" },
	];

	const summary: Row[] = [
		[{ value: `${STORE_NAME} sales report`, fontWeight: "bold", fontSize: 14 }],
		[text("Period"), text(`${periodLabel(overview.range)} (Lagos time)`)],
		[text("Compared with"), text(periodLabel(overview.previousRange))],
		[text("Created"), text(`${lagosDateTime(generatedAt)} (Lagos time)`)],
		...(overview.includesTestPayments ? [[text("Note"), text("This server uses a Paystack test key, so test payments are included.")]] : []),
		[],
		header("Figure", "This period", "Previous period", "Change"),
		kpiRow("Revenue", kpis.revenueKobo, money),
		kpiRow("Orders", kpis.orders, num),
		kpiRow("Average order value", kpis.averageOrderValueKobo, money),
		kpiRow("New customers", kpis.newCustomers, num),
		[],
		...NOTES.map((note) => [text(note)]),
		...(truncated ? [[text(`Only the first ${count.format(orders.length)} orders are listed on the Orders sheet.`)]] : []),
	];

	const sheets = [
		{ sheet: "Summary", data: summary, columns: [{ width: 22 }, { width: 30 }, { width: 18 }, { width: 10 }] },
		{
			sheet: "Sales per day",
			data: [header("Day", "Revenue", "Orders"), ...overview.daily.map((day): Row => [{ value: dayDate(day.day), type: Date, format: "dd mmm yyyy" }, money(day.revenueKobo), num(day.orders)])],
			columns: [{ width: 14 }, { width: 16 }, { width: 10 }],
			stickyRowsCount: 1,
		},
		{
			sheet: "Orders by status",
			data: [header("Status", "Orders"), ...overview.ordersByStatus.map((row): Row => [text(statusLabel(row.status)), num(row.count)])],
			columns: [{ width: 16 }, { width: 10 }],
		},
		{
			sheet: "Categories",
			data: [header("Category", "Item sales", "Units sold"), ...overview.revenueByCategory.map((row): Row => [text(row.name), money(row.revenueKobo), num(row.units)])],
			columns: [{ width: 30 }, { width: 16 }, { width: 12 }],
			stickyRowsCount: 1,
		},
		...(["byUnits", "byRevenue"] as const).map((key) => ({
			sheet: key === "byUnits" ? "Top products by units" : "Top products by sales",
			data: [
				header("Rank", "Product", "Units sold", "Item sales"),
				...overview.topProducts[key].map((row, index): Row => [num(index + 1), text(row.name), num(row.units), money(row.revenueKobo)]),
			],
			columns: [{ width: 6 }, { width: 36 }, { width: 12 }, { width: 16 }],
		})),
		{
			sheet: "Orders",
			data: [
				header("Order", "Placed (Lagos time)", "Status", "Payment", "Items", "Total", "Refunded"),
				...orders.map((order): Row => [
					text(orderNumber(order.id)),
					{ value: lagosWallClock(order.createdAt), type: Date, format: "dd mmm yyyy hh:mm" },
					text(statusLabel(order.status)),
					text(paymentLabel(order.paymentStatus)),
					num(order.itemCount),
					money(order.totalKobo),
					money(order.refundedKobo),
				]),
			],
			columns: [{ width: 12 }, { width: 20 }, { width: 12 }, { width: 18 }, { width: 8 }, { width: 16 }, { width: 14 }],
			stickyRowsCount: 1,
		},
	];
	return writeExcelFile(sheets).toBuffer();
};

// --- PDF ----------------------------------------------------------------------------------

type PdfColumn = { title: string; width: number; align?: "left" | "right" };

/** A simple table that continues on a new page (repeating its header) when it runs out of room. */
const drawTable = (doc: PDFKit.PDFDocument, title: string, columns: PdfColumn[], rows: string[][], empty = "None in this period.") => {
	const left = doc.page.margins.left;
	const bottom = () => doc.page.height - doc.page.margins.bottom - 20;
	const rowHeight = 16;
	const drawRow = (cells: string[], font: string) => {
		const y = doc.y;
		let x = left;
		doc.font(font).fontSize(9);
		cells.forEach((cell, index) => {
			const column = columns[index];
			doc.text(cell, x + 2, y + 3, { width: column.width - 4, height: 11, align: column.align ?? "left", ellipsis: true });
			x += column.width;
		});
		doc.y = y + rowHeight;
		doc.x = left;
	};
	const drawHeader = () => {
		drawRow(columns.map((column) => column.title), "Helvetica-Bold");
		const width = columns.reduce((sum, column) => sum + column.width, 0);
		doc.moveTo(left, doc.y - 1).lineTo(left + width, doc.y - 1).lineWidth(0.5).strokeColor("#999999").stroke();
	};

	if (doc.y + 60 > bottom()) doc.addPage();
	doc.font("Helvetica-Bold").fontSize(12).fillColor("#191919").text(title, left, doc.y + 8);
	doc.moveDown(0.3);
	if (rows.length === 0) {
		doc.font("Helvetica").fontSize(9).fillColor("#666666").text(empty, left);
		doc.fillColor("#191919");
		return;
	}
	drawHeader();
	for (const row of rows) {
		if (doc.y + rowHeight > bottom()) {
			doc.addPage();
			drawHeader();
		}
		drawRow(row, "Helvetica");
	}
};

export const buildPdf = (report: ExportReport, options: { compress?: boolean } = {}): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		const { overview, orders, truncated, generatedAt } = report;
		const doc = new PDFDocument({
			size: "A4",
			margin: 40,
			bufferPages: true,
			compress: options.compress ?? true,
			info: { Title: `${STORE_NAME} sales report, ${periodLabel(overview.range)}`, Author: STORE_NAME },
		});
		const chunks: Buffer[] = [];
		doc.on("data", (chunk: Buffer) => chunks.push(chunk));
		doc.on("end", () => resolve(Buffer.concat(chunks)));
		doc.on("error", reject);

		const left = doc.page.margins.left;
		doc.fillColor("#191919").font("Helvetica-Bold").fontSize(18).text(`${STORE_NAME} sales report`, left);
		doc.font("Helvetica").fontSize(10).fillColor("#444444");
		doc.text(`${periodLabel(overview.range)} (Lagos time), compared with ${periodLabel(overview.previousRange)}`);
		doc.text(`Created ${lagosDateTime(generatedAt)} (Lagos time)`);
		if (overview.includesTestPayments) doc.text("This server uses a Paystack test key, so test payments are included.");
		doc.fillColor("#191919").moveDown(0.5);

		const { kpis } = overview;
		const money3 = (kpi: typeof kpis.revenueKobo) => [ngn(kpi.value), ngn(kpi.previous), changeText(kpi.changePct)];
		const count3 = (kpi: typeof kpis.orders) => [count.format(kpi.value), count.format(kpi.previous), changeText(kpi.changePct)];
		const figure: PdfColumn[] = [
			{ title: "Figure", width: 150 },
			{ title: "This period", width: 125, align: "right" },
			{ title: "Previous period", width: 125, align: "right" },
			{ title: "Change", width: 80, align: "right" },
		];
		drawTable(doc, "Key figures", figure, [
			["Revenue", ...money3(kpis.revenueKobo)],
			["Orders", ...count3(kpis.orders)],
			["Average order value", ...money3(kpis.averageOrderValueKobo)],
			["New customers", ...count3(kpis.newCustomers)],
		]);

		drawTable(
			doc,
			"Orders by status",
			[{ title: "Status", width: 150 }, { title: "Orders", width: 80, align: "right" }],
			overview.ordersByStatus.map((row) => [statusLabel(row.status), count.format(row.count)]),
		);
		drawTable(
			doc,
			"Item sales by category",
			[{ title: "Category", width: 240 }, { title: "Item sales", width: 130, align: "right" }, { title: "Units sold", width: 80, align: "right" }],
			overview.revenueByCategory.map((row) => [row.name, ngn(row.revenueKobo), count.format(row.units)]),
		);
		const productColumns: PdfColumn[] = [
			{ title: "#", width: 30, align: "right" },
			{ title: "Product", width: 260 },
			{ title: "Units sold", width: 80, align: "right" },
			{ title: "Item sales", width: 130, align: "right" },
		];
		drawTable(doc, "Top products by units sold", productColumns, overview.topProducts.byUnits.map((row, i) => [String(i + 1), row.name, count.format(row.units), ngn(row.revenueKobo)]));
		drawTable(doc, "Top products by item sales", productColumns, overview.topProducts.byRevenue.map((row, i) => [String(i + 1), row.name, count.format(row.units), ngn(row.revenueKobo)]));
		drawTable(
			doc,
			"Sales per day",
			[{ title: "Day", width: 120 }, { title: "Revenue", width: 130, align: "right" }, { title: "Orders", width: 80, align: "right" }],
			overview.daily.map((day) => [dayLabel(day.day), ngn(day.revenueKobo), count.format(day.orders)]),
		);
		drawTable(
			doc,
			truncated ? `Orders (first ${count.format(orders.length)})` : "Orders",
			[
				{ title: "Order", width: 70 },
				{ title: "Placed (Lagos)", width: 90 },
				{ title: "Status", width: 70 },
				{ title: "Payment", width: 90 },
				{ title: "Items", width: 40, align: "right" },
				{ title: "Total", width: 85, align: "right" },
				{ title: "Refunded", width: 70, align: "right" },
			],
			orders.map((order) => [
				orderNumber(order.id),
				lagosDateTime(order.createdAt),
				statusLabel(order.status),
				paymentLabel(order.paymentStatus),
				count.format(order.itemCount),
				ngn(order.totalKobo),
				order.refundedKobo ? ngn(order.refundedKobo) : "-",
			]),
			"No orders were placed in this period.",
		);

		doc.moveDown(1);
		doc.font("Helvetica").fontSize(8).fillColor("#666666");
		for (const note of NOTES) doc.text(note, left, undefined, { width: doc.page.width - left * 2 });

		// Page numbers, once every page exists.
		const { start, count: pages } = doc.bufferedPageRange();
		for (let i = start; i < start + pages; i++) {
			doc.switchToPage(i);
			// Writing below the bottom margin would start a new page, so lift it for the footer.
			const margin = doc.page.margins.bottom;
			doc.page.margins.bottom = 0;
			doc.font("Helvetica").fontSize(8).fillColor("#666666");
			doc.text(`${STORE_NAME} sales report, ${periodLabel(overview.range)} - page ${i + 1} of ${pages}`, left, doc.page.height - 30, {
				width: doc.page.width - left * 2,
				align: "center",
				lineBreak: false,
			});
			doc.page.margins.bottom = margin;
		}
		doc.end();
	});
