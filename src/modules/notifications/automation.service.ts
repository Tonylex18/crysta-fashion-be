import { OrderStatus, PaymentStatus, RefundStatus, UserRole } from "../../generated/prisma/client";
import sendEmail from "../../utils/sendMail/nodeMailer";
import { renderEmailTemplate } from "../../utils/sendMail/templates";
import { prisma } from "../../utils/prisma";
import logger from "../../utils/logging";
import { purgeExpiredShopperActivity } from "../personalisation/personalisation.service";
import { purgeOldActivityCounts } from "../insights/activity-insights.service";

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const LOW_STOCK_THRESHOLD = 5;

// Scheduled emails go out at fixed Lagos times (WAT, UTC+1, no daylight saving) and never on
// boot: a restart or redeploy must not email anyone. A slot can only be sent during its first
// hour; each recipient is claimed in the database before sending, so overlapping instances
// (e.g. during a rolling deploy) can't send twice.
const LAGOS_OFFSET_MS = ONE_HOUR_MS;
const DIGEST_HOUR = 8; // daily newsletter digest, 08:00 Lagos
const WEEKLY_REPORT_DAY = 1; // Monday
const WEEKLY_REPORT_HOUR = 8; // 08:00 Lagos
const SEND_WINDOW_MS = ONE_HOUR_MS;
const SCHEDULER_TICK_MS = 5 * 60 * 1000;
const ACTIVITY_PURGE_HOUR = 3; // personalisation history clean-up, 03:00 Lagos

/** The most recent daily slot at `hour` (Lagos time) that is not in the future. */
export const latestDailySlot = (now: Date, hour: number) => {
  const lagos = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const slot = Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate(), hour) - LAGOS_OFFSET_MS;
  return new Date(slot <= now.getTime() ? slot : slot - ONE_DAY_MS);
};

/** The most recent weekly slot on `day` (0 = Sunday) at `hour` (Lagos time) that is not in the future. */
export const latestWeeklySlot = (now: Date, day: number, hour: number) => {
  const daily = latestDailySlot(now, hour);
  const lagosDay = new Date(daily.getTime() + LAGOS_OFFSET_MS).getUTCDay();
  return new Date(daily.getTime() - ((lagosDay - day + 7) % 7) * ONE_DAY_MS);
};

const isWithinSendWindow = (now: Date, slot: Date) => now.getTime() - slot.getTime() < SEND_WINDOW_MS;

let automationJobsStarted = false;
const storefrontUrl = process.env.FRONTEND_URL || "http://localhost:5173";
const dashboardUrl = `${storefrontUrl.replace(/\/$/, "")}/dashboard`;

const formatCurrency = (kobo: number) =>
  new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    minimumFractionDigits: 2,
  }).format((kobo || 0) / 100);

const formatOrderStatusLabel = (status: OrderStatus | string) =>
  String(status).replace(/_/g, " ").toLowerCase();

const formatPaymentStatusLabel = (status: PaymentStatus | string) =>
  String(status).replace(/_/g, " ").toLowerCase();

export const subscribeEmailToNewsletter = async (payload: {
  email: string;
  userId?: string | null;
  source?: string;
}) => {
  const existingSubscription = await prisma.newsletterSubscription.findUnique({
    where: { email: payload.email },
    select: { id: true, isActive: true },
  });

  const subscription = await prisma.newsletterSubscription.upsert({
    where: { email: payload.email },
    update: {
      isActive: true,
      userId: payload.userId ?? undefined,
      source: payload.source ?? undefined,
      subscribedAt: new Date(),
    },
    create: {
      email: payload.email,
      userId: payload.userId ?? undefined,
      source: payload.source,
      isActive: true,
    },
  });

  if (!existingSubscription || !existingSubscription.isActive) {
    const text = [
      "Hello,",
      "",
      "You have been subscribed to enewa_collection updates.",
      "You will receive new product drops, flash sales, promos, and order activity updates by email.",
    ].join("\n");

    const html = renderEmailTemplate({
      preheader: "You are now subscribed to enewa_collection updates.",
      eyebrow: "Newsletter",
      title: "Welcome to enewa_collection updates",
      summary: "You are now subscribed to professional product, promo, and order activity updates from enewa_collection.",
      greeting: "Hello,",
      highlights: [
        "New product drops and arrivals",
        "Flash sales and promo campaigns",
        "Order updates from pending to delivered",
      ],
      action: {
        label: "Start shopping",
        url: storefrontUrl,
      },
    });

    // Best effort: the subscription is already saved, so a mail failure must not fail the
    // request (or the account signup that also calls this).
    try {
      await sendEmail(subscription.email, "Welcome to enewa_collection updates", text, html);
    } catch (error: any) {
      logger.errors.error(`Newsletter welcome email failed for subscription ${subscription.id}: ${error?.message}`);
    }
  }

  return subscription;
};

export const sendOrderConfirmationEmail = async (order: any) => {
  const email = order?.user?.email;
  if (!email) return;

  const items = Array.isArray(order.items)
    ? order.items
        .map((item: any) => {
          const specs = [item.selectedSize ? `Size ${item.selectedSize}` : null, item.selectedColor ? `Color ${item.selectedColor}` : null]
            .filter(Boolean)
            .join(", ");
          return `- ${item.name} x${item.quantity}${specs ? ` (${specs})` : ""}`;
        })
        .join("\n")
    : "";

  const subject = "Your order has been received";
  const text = [
    `Hello ${order.user.name || "Customer"},`,
    "",
    `Your order ${order.id} is now ${formatOrderStatusLabel(order.status)}.`,
    `Total: ${formatCurrency(order.totals?.grandTotalKobo || 0)}`,
    "",
    "Items:",
    items || "- No items recorded",
    "",
    "We will email you again as your order moves through processing, shipping, and delivery.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: `Order ${order.id} has been received.`,
    eyebrow: "Order confirmation",
    title: "Your order has been received",
    summary: `Order ${order.id} is now ${formatOrderStatusLabel(order.status)}.`,
    greeting: `Hello ${order.user.name || "Customer"},`,
    metrics: [
      { label: "Order", value: order.id.slice(-8).toUpperCase() },
      { label: "Status", value: formatOrderStatusLabel(order.status) },
      { label: "Total", value: formatCurrency(order.totals?.grandTotalKobo || 0) },
    ],
    paragraphs: [
      "Your payment was recorded successfully and the fulfilment team can now prepare your items.",
      "We will send fresh updates as the order moves into processing, shipping, and delivery.",
    ],
    highlights: items ? items.split("\n").map((line: string) => line.replace(/^- /, "")) : ["No items recorded"],
    action: {
      label: "View my account",
      url: dashboardUrl,
    },
  });

  await sendEmail(email, subject, text, html);
};

export const sendOrderStatusEmail = async (order: any, status: OrderStatus | string) => {
  const email = order?.user?.email;
  if (!email) return;

  const subject = `Order update: ${formatOrderStatusLabel(status)}`;
  const text = [
    `Hello ${order.user?.name || "Customer"},`,
    "",
    `Your order ${order.id} status is now ${formatOrderStatusLabel(status)}.`,
    `Payment status: ${formatPaymentStatusLabel(order.payment?.status || PaymentStatus.PENDING)}.`,
    `Order total: ${formatCurrency(order.totals?.grandTotalKobo || 0)}`,
    "",
    "Thank you for shopping with enewa_collection.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: `Order ${order.id} is now ${formatOrderStatusLabel(status)}.`,
    eyebrow: "Order update",
    title: "Your order status changed",
    summary: `Your order is now ${formatOrderStatusLabel(status)}.`,
    greeting: `Hello ${order.user?.name || "Customer"},`,
    metrics: [
      { label: "Order", value: order.id.slice(-8).toUpperCase() },
      { label: "Order status", value: formatOrderStatusLabel(status) },
      { label: "Payment", value: formatPaymentStatusLabel(order.payment?.status || PaymentStatus.PENDING) },
      { label: "Total", value: formatCurrency(order.totals?.grandTotalKobo || 0) },
    ],
    paragraphs: [
      "This email confirms the latest fulfilment progress on your order.",
    ],
    action: {
      label: "Track order activity",
      url: dashboardUrl,
    },
  });

  await sendEmail(email, subject, text, html);
};

type PickupEmailOrder = {
  id: string;
  user?: { name?: string | null; email?: string | null } | null;
  pickup?: {
    stationName: string;
    stationAddress: string;
    city: string;
    state: string;
    logisticsName: string;
    logisticsPhone: string;
    contactName: string;
    driverName?: string | null;
    driverPhone?: string | null;
    waybillNumber?: string | null;
  } | null;
};

/** Pickup order left for the park: tells the customer who is driving it there. */
export const sendPickupDispatchedEmail = async (order: PickupEmailOrder) => {
  const email = order.user?.email;
  const pickup = order.pickup;
  if (!email || !pickup) return;
  const number = order.id.slice(-8).toUpperCase();
  const greeting = `Hello ${order.user?.name || "Customer"},`;
  const driver = [pickup.driverName, pickup.driverPhone].filter(Boolean).join(", ");
  const station = `${pickup.stationName}, ${pickup.city}`;

  const text = [
    greeting,
    "",
    `Your order ${number} has been dispatched to ${station}.`,
    `Driver: ${driver}`,
    ...(pickup.waybillNumber ? [`Waybill: ${pickup.waybillNumber}`] : []),
    "",
    "We'll email you again when it's ready to collect.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: `Order ${number} is on its way to ${station}.`,
    eyebrow: "Order dispatched",
    title: "Your order is on its way",
    summary: `Your order has been dispatched to ${station}.`,
    greeting,
    metrics: [
      { label: "Order", value: number },
      { label: "Pickup station", value: station },
      { label: "Driver", value: pickup.driverName || "-" },
      { label: "Driver phone", value: pickup.driverPhone || "-" },
      ...(pickup.waybillNumber ? [{ label: "Waybill", value: pickup.waybillNumber }] : []),
    ],
    paragraphs: ["We'll email you again when it's ready to collect."],
    action: { label: "View your order", url: dashboardUrl },
  });

  await sendEmail(email, `Order ${number} is on its way`, text, html);
};

/** Pickup order has arrived at the park: where to collect it and who to ask for. */
export const sendPickupReadyEmail = async (order: PickupEmailOrder) => {
  const email = order.user?.email;
  const pickup = order.pickup;
  if (!email || !pickup) return;
  const number = order.id.slice(-8).toUpperCase();
  const greeting = `Hello ${order.user?.name || "Customer"},`;
  const where = `${pickup.stationName}, ${pickup.stationAddress}, ${pickup.city}`;
  const park = `${pickup.logisticsName}, ${pickup.logisticsPhone}`;

  const text = [
    greeting,
    "",
    `Your order ${number} is ready to collect at ${where}.`,
    `Collected by: ${pickup.contactName}`,
    `Park contact: ${park}`,
    "",
    "Please bring your order number.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: `Order ${number} is ready to collect at ${pickup.stationName}.`,
    eyebrow: "Ready for pickup",
    title: "Your order is ready for pickup",
    summary: `Your order is ready to collect at ${pickup.stationName}.`,
    greeting,
    metrics: [
      { label: "Order", value: number },
      { label: "Pickup station", value: where },
      { label: "Collected by", value: pickup.contactName },
      { label: "Park contact", value: park },
    ],
    paragraphs: ["Please bring your order number."],
    action: { label: "View your order", url: dashboardUrl },
  });

  await sendEmail(email, `Order ${number} is ready for pickup`, text, html);
};

export const sendPaymentStatusEmail = async (order: any, paymentStatus: PaymentStatus | string) => {
  const email = order?.user?.email;
  if (!email) return;

  const subject = `Payment update: ${formatPaymentStatusLabel(paymentStatus)}`;
  const text = [
    `Hello ${order.user?.name || "Customer"},`,
    "",
    `The payment status for order ${order.id} is now ${formatPaymentStatusLabel(paymentStatus)}.`,
    `Order status: ${formatOrderStatusLabel(order.status || OrderStatus.PENDING_FULFILLMENT)}.`,
    "",
    "If you have questions, reply to our support channels with your order reference.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: `Payment status for order ${order.id} is now ${formatPaymentStatusLabel(paymentStatus)}.`,
    eyebrow: "Payment update",
    title: "Your payment status changed",
    summary: `The payment for your order is now ${formatPaymentStatusLabel(paymentStatus)}.`,
    greeting: `Hello ${order.user?.name || "Customer"},`,
    metrics: [
      { label: "Order", value: order.id.slice(-8).toUpperCase() },
      { label: "Payment", value: formatPaymentStatusLabel(paymentStatus) },
      { label: "Order status", value: formatOrderStatusLabel(order.status || OrderStatus.PENDING_FULFILLMENT) },
    ],
    paragraphs: [
      "Keep this update for your records. If you need help, contact support with your order reference.",
    ],
    action: {
      label: "Open my dashboard",
      url: dashboardUrl,
    },
  });

  await sendEmail(email, subject, text, html);
};

/** Sent when Paystack charged the customer but the order could not be created. */
export const sendFailedFulfillmentEmail = async (payload: {
  email: string;
  name?: string | null;
  reference: string;
  amountKobo: number;
  refundStarted: boolean;
}) => {
  const name = payload.name || "Customer";
  const amount = formatCurrency(payload.amountKobo);
  const refundLine = payload.refundStarted
    ? `We have started a full refund of ${amount}. Depending on your bank it can take a few working days to reach you.`
    : `We will refund the full ${amount}. Our team has been notified and will process it shortly.`;

  const text = [
    `Hello ${name},`,
    "",
    "We received your payment, but we couldn't complete your order because one or more items are no longer available.",
    refundLine,
    `Payment reference: ${payload.reference}`,
    "",
    "We're sorry for the inconvenience. Contact support with your payment reference if you have questions.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: "We couldn't complete your order and are refunding your payment.",
    eyebrow: "Order update",
    title: "We couldn't complete your order",
    summary: "One or more items sold out before your order could be placed.",
    greeting: `Hello ${name},`,
    metrics: [
      { label: "Amount", value: amount },
      { label: "Refund", value: payload.refundStarted ? "Started" : "Being arranged" },
    ],
    paragraphs: [refundLine, `Payment reference: ${payload.reference}`],
    action: {
      label: "Continue shopping",
      url: storefrontUrl,
    },
  });

  await sendEmail(payload.email, "We couldn't complete your order: refund on the way", text, html);
};

// Goes to whatever address the visitor typed, so it repeats nothing they wrote: otherwise the contact
// form could be used to send our email, with their text in it, to anyone.
export const sendContactAcknowledgementEmail = async (payload: { email: string }) => {
  const text = [
    "Hello,",
    "",
    "We have received your message.",
    "Our team will review it and get back to you as soon as possible.",
    "",
    "Thanks for contacting enewa_collection.",
  ].join("\n");

  const html = renderEmailTemplate({
    preheader: "We received your message.",
    eyebrow: "Support",
    title: "We received your message",
    summary: "Our team has your message and will review it shortly.",
    greeting: "Hello,",
    paragraphs: [
      "A support team member will review your message and respond as soon as possible.",
      "You can reply to this email if you need to add more context.",
    ],
    action: {
      label: "Visit the store",
      url: storefrontUrl,
    },
  });

  await sendEmail(payload.email, "We received your message", text, html);
};

export const notifyLowStockProducts = async (productIds: string[]) => {
  if (productIds.length === 0) return [];

  return prisma.product.findMany({
    where: {
      id: { in: productIds },
      stock: { lte: LOW_STOCK_THRESHOLD },
    },
    select: {
      id: true,
      name: true,
      stock: true,
    },
  });
};

/** Sends the digest for `slotStart` to active subscribers who haven't had one since that slot. */
export const sendDailyNewsletterDigest = async (slotStart: Date) => {
  const now = new Date();
  const notSentThisSlot = [{ lastDigestSentAt: null }, { lastDigestSentAt: { lt: slotStart } }];

  const subscribers = await prisma.newsletterSubscription.findMany({
    where: {
      isActive: true,
      OR: notSentThisSlot,
    },
    take: 250,
  });

  if (subscribers.length === 0) return;

  const since = new Date(now.getTime() - 24 * ONE_HOUR_MS);
  const [products, flashSales] = await Promise.all([
    prisma.product.findMany({
      where: {
        isActive: true,
        createdAt: { gte: since },
      },
      orderBy: { createdAt: "desc" },
      take: 8,
      select: { name: true, createdAt: true, priceKobo: true },
    }),
    prisma.flashSale.findMany({
      where: {
        OR: [{ createdAt: { gte: since } }, { updatedAt: { gte: since } }],
      },
      orderBy: { startsAt: "desc" },
      take: 5,
      select: { title: true, discountPercentage: true, startsAt: true, endsAt: true, isEnabled: true },
    }),
  ]);

  if (products.length === 0 && flashSales.length === 0) {
    return;
  }

  const productLines = products.map(
    (product) => `- ${product.name}${typeof product.priceKobo === "number" ? ` (${formatCurrency(product.priceKobo)})` : ""}`,
  );
  const saleLines = flashSales.map(
    (sale) => `- ${sale.title}: ${sale.discountPercentage}% off${sale.isEnabled ? " (live)" : ""}`,
  );

  await Promise.all(
    subscribers.map(async (subscriber) => {
      const text = [
        "Hello,",
        "",
        "Here is your enewa_collection daily update.",
        "",
        products.length > 0 ? "New products:" : null,
        products.length > 0 ? productLines.join("\n") : null,
        flashSales.length > 0 ? "" : null,
        flashSales.length > 0 ? "Flash sales and promos:" : null,
        flashSales.length > 0 ? saleLines.join("\n") : null,
      ]
        .filter(Boolean)
        .join("\n");

      const html = renderEmailTemplate({
        preheader: "Today’s new products, flash sales, and promos from enewa_collection.",
        eyebrow: "Daily digest",
        title: "Your daily enewa_collection update",
        summary: "Here is a curated look at new arrivals and current promo activity.",
        highlights: [
          ...productLines,
          ...saleLines,
        ],
        metrics: [
          { label: "New products", value: String(products.length) },
          { label: "Promos", value: String(flashSales.length) },
        ],
        action: {
          label: "Browse the store",
          url: storefrontUrl,
        },
      });

      // Claim this subscriber for the slot first; another instance may be sending too.
      const claimed = await prisma.newsletterSubscription.updateMany({
        where: { id: subscriber.id, OR: notSentThisSlot },
        data: { lastDigestSentAt: now },
      });
      if (claimed.count === 0) return;

      try {
        await sendEmail(subscriber.email, "Your daily enewa_collection update", text, html);
      } catch (error) {
        await prisma.newsletterSubscription.update({
          where: { id: subscriber.id },
          data: { lastDigestSentAt: subscriber.lastDigestSentAt },
        });
        throw error;
      }
    }),
  );
};

/** Sends the weekly report for `slotStart` to admins who want it and haven't had it since that slot. */
export const sendWeeklyAdminReports = async (slotStart: Date) => {
  const admins = await prisma.user.findMany({
    where: { role: UserRole.ADMIN },
    include: { adminNotificationPreference: true },
  });

  if (admins.length === 0) return;

  const now = new Date();
  const since = new Date(now.getTime() - 7 * 24 * ONE_HOUR_MS);

  const [orders, lowStockCount, newMessagesCount] = await Promise.all([
    prisma.order.findMany({
      where: { createdAt: { gte: since } },
      include: { totals: true },
    }),
    prisma.product.count({ where: { stock: { lte: LOW_STOCK_THRESHOLD } } }),
    prisma.contactMessage.count({ where: { createdAt: { gte: since } } }),
  ]);

  const deliveredCount = orders.filter((order) => order.status === OrderStatus.DELIVERED).length;
  const processingCount = orders.filter((order) => order.status === OrderStatus.PROCESSING).length;
  const cancelledCount = orders.filter((order) => order.status === OrderStatus.CANCELLED).length;
  const revenueKobo = orders.reduce((sum, order) => sum + (order.totals?.grandTotalKobo || 0), 0);

  await Promise.all(
    admins.map(async (admin) => {
      const preferences = admin.adminNotificationPreference;
      const weeklyReportsEnabled = preferences?.weeklyReports ?? true;
      const lastSentAt = preferences?.lastWeeklyReportSentAt ?? null;

      if (!weeklyReportsEnabled) return;
      if (lastSentAt && lastSentAt >= slotStart) return;

      const text = [
        `Hello ${admin.name || "Admin"},`,
        "",
        "Here is your enewa_collection weekly report.",
        `Orders created: ${orders.length}`,
        `Revenue: ${formatCurrency(revenueKobo)}`,
        `Processing orders: ${processingCount}`,
        `Delivered orders: ${deliveredCount}`,
        `Cancelled orders: ${cancelledCount}`,
        `Low stock products: ${lowStockCount}`,
        `Customer messages received: ${newMessagesCount}`,
      ].join("\n");

      const html = renderEmailTemplate({
        preheader: "Your weekly enewa_collection sales report is ready.",
        eyebrow: "Admin report",
        title: "Weekly enewa_collection sales report",
        summary: "A weekly summary of store performance, stock pressure, and customer activity.",
        greeting: `Hello ${admin.name || "Admin"},`,
        metrics: [
          { label: "Orders", value: String(orders.length) },
          { label: "Revenue", value: formatCurrency(revenueKobo) },
          { label: "Processing", value: String(processingCount) },
          { label: "Delivered", value: String(deliveredCount) },
        ],
        highlights: [
          `Cancelled orders: ${cancelledCount}`,
          `Low stock products: ${lowStockCount}`,
          `Customer messages: ${newMessagesCount}`,
        ],
        footerNote: "This automated report reflects activity recorded over the last seven days.",
      });

      // Claim this admin for the slot first; another instance may be sending too.
      // (createMany + skipDuplicates is INSERT ... ON CONFLICT DO NOTHING: safe when both race.)
      await prisma.adminNotificationPreference.createMany({
        data: [{ userId: admin.id }],
        skipDuplicates: true,
      });
      const claimed = await prisma.adminNotificationPreference.updateMany({
        where: {
          userId: admin.id,
          OR: [{ lastWeeklyReportSentAt: null }, { lastWeeklyReportSentAt: { lt: slotStart } }],
        },
        data: { lastWeeklyReportSentAt: now },
      });
      if (claimed.count === 0) return;

      try {
        await sendEmail(admin.email, "Weekly enewa_collection sales report", text, html);
      } catch (error) {
        await prisma.adminNotificationPreference.update({
          where: { userId: admin.id },
          data: { lastWeeklyReportSentAt: lastSentAt },
        });
        throw error;
      }
    }),
  );
};

export const startAutomationJobs = () => {
  if (automationJobsStarted) return;
  automationJobsStarted = true;

  // Nothing runs at boot. Every few minutes, check whether a slot has just started.
  const runDueJobs = async () => {
    const now = new Date();
    const digestSlot = latestDailySlot(now, DIGEST_HOUR);
    const weeklySlot = latestWeeklySlot(now, WEEKLY_REPORT_DAY, WEEKLY_REPORT_HOUR);
    const purgeSlot = latestDailySlot(now, ACTIVITY_PURGE_HOUR);
    try {
      // Only deletes, so running it on several ticks of its hour (or on several instances) is harmless.
      if (isWithinSendWindow(now, purgeSlot)) {
        const removed = await purgeExpiredShopperActivity(now);
        if (removed > 0) logger.general.info(`Removed ${removed} expired personalisation history rows`);
        const oldCounts = await purgeOldActivityCounts(now);
        if (oldCounts > 0) logger.general.info(`Removed ${oldCounts} expired activity total rows`);
      }
      if (isWithinSendWindow(now, digestSlot)) await sendDailyNewsletterDigest(digestSlot);
      if (isWithinSendWindow(now, weeklySlot)) await sendWeeklyAdminReports(weeklySlot);
    } catch (error) {
      console.error("Automation jobs failed:", error);
    }
  };

  setInterval(() => {
    void runDueJobs();
  }, SCHEDULER_TICK_MS).unref();
};
