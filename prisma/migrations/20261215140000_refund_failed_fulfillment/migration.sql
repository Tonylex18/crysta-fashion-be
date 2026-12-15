-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'FAILED_FULFILLMENT';

-- A refund can now exist for a payment that never became an order.
ALTER TABLE "Refund" ALTER COLUMN "orderId" DROP NOT NULL;

-- One refund per Paystack payment reference (idempotency for webhook retries).
DROP INDEX "Refund_paymentReference_idx";
CREATE UNIQUE INDEX "Refund_paymentReference_key" ON "Refund"("paymentReference");
