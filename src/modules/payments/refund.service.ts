import { prisma } from "../../utils/prisma";
import logger from "../../utils/logging";
import { PaymentStatus, RefundStatus } from "../../generated/prisma/client";
import { paystackService } from "./paystack.service";

type RefundableOrder = {
  id: string;
  payment: { reference: string; status: PaymentStatus } | null;
  totals: { grandTotalKobo: number } | null;
};

const updateRefundState = async (params: {
  orderId: string;
  reference: string;
  refundStatus: RefundStatus;
  paymentStatus: PaymentStatus;
  processedAt?: Date | null;
}) => {
  await prisma.$transaction(async (tx: any) => {
    await tx.refund.updateMany({
      where: { orderId: params.orderId },
      data: {
        status: params.refundStatus,
        processedAt: params.processedAt ?? null,
      },
    });

    await tx.order.update({
      where: { id: params.orderId },
      data: {
        payment: {
          update: {
            status: params.paymentStatus,
          },
        },
      },
    });

    await tx.payment.updateMany({
      where: { reference: params.reference },
      data: {
        status: params.paymentStatus,
      },
    });
  });
};

const parsePaystackDate = (value?: string | null) => {
  if (!value) return new Date();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
};

const sortRefundsNewestFirst = <T extends { updatedAt?: string; createdAt?: string; refunded_at?: string | null }>(
  refunds: T[],
) => {
  return refunds.slice().sort((a, b) => {
    const aDate = new Date(a.updatedAt || a.refunded_at || a.createdAt || 0).getTime();
    const bDate = new Date(b.updatedAt || b.refunded_at || b.createdAt || 0).getTime();
    return bDate - aDate;
  });
};

const markRefundFailed = async (orderId: string, reference: string, message: string) => {
  logger.errors.error(`refund.failed ${orderId} ${reference}: ${message}`);
  await updateRefundState({
    orderId,
    reference,
    refundStatus: RefundStatus.FAILED,
    paymentStatus: PaymentStatus.REFUND_FAILED,
    processedAt: new Date(),
  });
};

export const refundViaPaystack = async (order: RefundableOrder) => {
  if (!order.payment?.reference) {
    throw new Error("Missing payment reference");
  }

  if (order.payment.status === PaymentStatus.REFUNDED) {
    throw new Error("Already refunded");
  }

  const amountKobo = order.totals?.grandTotalKobo ?? 0;
  const reference = order.payment.reference;

  const refund = await prisma.$transaction(async (tx: any) => {
    const existing = await tx.refund.findUnique({
      where: { orderId: order.id },
    });

    if (existing && existing.status !== RefundStatus.FAILED) {
      throw new Error("Refund already initiated");
    }

    const updatedRefund = existing
      ? await tx.refund.update({
          where: { id: existing.id },
          data: {
            status: RefundStatus.PENDING,
            amountKobo,
            paymentReference: reference,
            processedAt: null,
          },
        })
      : await tx.refund.create({
          data: {
            orderId: order.id,
            paymentReference: reference,
            amountKobo,
            status: RefundStatus.PENDING,
          },
        });

    await tx.order.update({
      where: { id: order.id },
      data: { payment: { update: { status: PaymentStatus.REFUND_PENDING } } },
    });

    await tx.payment.updateMany({
      where: { reference },
      data: { status: PaymentStatus.REFUND_PENDING },
    });

    return updatedRefund;
  });

  try {
    await paystackService.refundTransaction({ transaction: reference });
    logger.general.info(`refund.initiated ${order.id} ${reference}`);
    return refund;
  } catch (error: any) {
    await markRefundFailed(order.id, reference, error.message || "Refund request failed");
    throw error;
  }
};

export const reconcileRefundStatus = async (params: {
  orderId: string;
  reference: string;
  paymentStatus?: PaymentStatus | null;
  refundStatus?: RefundStatus | null;
}) => {
  if (
    params.paymentStatus &&
    params.paymentStatus !== PaymentStatus.REFUND_PENDING &&
    params.paymentStatus !== PaymentStatus.REFUND_FAILED
  ) {
    return false;
  }

  if (params.refundStatus && params.refundStatus !== RefundStatus.PENDING) {
    return false;
  }

  const verifiedTransaction = await paystackService.verifyTransaction(params.reference);
  const normalizedTransactionStatus = String(verifiedTransaction?.status || "").toLowerCase();

  if (normalizedTransactionStatus === "reversed") {
    await updateRefundState({
      orderId: params.orderId,
      reference: params.reference,
      refundStatus: RefundStatus.SUCCESS,
      paymentStatus: PaymentStatus.REFUNDED,
      processedAt: parsePaystackDate(verifiedTransaction?.updated_at || verifiedTransaction?.paid_at),
    });
    logger.general.info(`refund.reconciled ${params.orderId} ${params.reference} reversed`);
    return true;
  }

  const transactionId = verifiedTransaction?.id;
  if (!transactionId) {
    return false;
  }

  const refunds = await paystackService.listRefunds({
    transaction: transactionId,
    perPage: 50,
  });
  const latestRefund = sortRefundsNewestFirst(refunds)[0];

  if (!latestRefund?.status) {
    return false;
  }

  const refundStatus = String(latestRefund.status).toLowerCase();
  if (refundStatus === "processed") {
    await updateRefundState({
      orderId: params.orderId,
      reference: params.reference,
      refundStatus: RefundStatus.SUCCESS,
      paymentStatus: PaymentStatus.REFUNDED,
      processedAt: parsePaystackDate(latestRefund.refunded_at || latestRefund.updatedAt || latestRefund.createdAt),
    });
    logger.general.info(`refund.reconciled ${params.orderId} ${params.reference} processed`);
    return true;
  }

  if (refundStatus === "failed") {
    await updateRefundState({
      orderId: params.orderId,
      reference: params.reference,
      refundStatus: RefundStatus.FAILED,
      paymentStatus: PaymentStatus.REFUND_FAILED,
      processedAt: parsePaystackDate(latestRefund.updatedAt || latestRefund.createdAt),
    });
    logger.general.info(`refund.reconciled ${params.orderId} ${params.reference} failed`);
    return true;
  }

  return false;
};
