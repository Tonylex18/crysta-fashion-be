-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "OrderStatus" ADD VALUE 'DISPATCHED';
ALTER TYPE "OrderStatus" ADD VALUE 'READY_FOR_PICKUP';
ALTER TYPE "OrderStatus" ADD VALUE 'COLLECTED';

-- CreateTable
CREATE TABLE "PickupStation" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "googlePlaceId" TEXT,
    "logisticsName" TEXT NOT NULL,
    "logisticsPhone" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PickupStation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CheckoutPickup" (
    "id" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "stationId" TEXT NOT NULL,
    "contactName" TEXT NOT NULL,
    "contactPhone" TEXT NOT NULL,

    CONSTRAINT "CheckoutPickup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderPickup" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "stationId" TEXT,
    "stationName" TEXT NOT NULL,
    "stationAddress" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "logisticsName" TEXT NOT NULL,
    "logisticsPhone" TEXT NOT NULL,
    "contactName" TEXT NOT NULL,
    "contactPhone" TEXT NOT NULL,
    "driverName" TEXT,
    "driverPhone" TEXT,
    "waybillNumber" TEXT,
    "dispatchedAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "collectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderPickup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PickupAreaRequest" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PickupAreaRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerNotification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "link" TEXT,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerNotification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PickupStation_googlePlaceId_key" ON "PickupStation"("googlePlaceId");

-- CreateIndex
CREATE INDEX "PickupStation_state_isActive_idx" ON "PickupStation"("state", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutPickup_checkoutId_key" ON "CheckoutPickup"("checkoutId");

-- CreateIndex
CREATE INDEX "CheckoutPickup_stationId_idx" ON "CheckoutPickup"("stationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderPickup_orderId_key" ON "OrderPickup"("orderId");

-- CreateIndex
CREATE INDEX "OrderPickup_stationId_idx" ON "OrderPickup"("stationId");

-- CreateIndex
CREATE INDEX "PickupAreaRequest_state_idx" ON "PickupAreaRequest"("state");

-- CreateIndex
CREATE UNIQUE INDEX "PickupAreaRequest_state_email_key" ON "PickupAreaRequest"("state", "email");

-- CreateIndex
CREATE INDEX "CustomerNotification_userId_isRead_createdAt_idx" ON "CustomerNotification"("userId", "isRead", "createdAt");

-- CreateIndex
CREATE INDEX "CustomerNotification_orderId_idx" ON "CustomerNotification"("orderId");

-- AddForeignKey
ALTER TABLE "CheckoutPickup" ADD CONSTRAINT "CheckoutPickup_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "Checkout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutPickup" ADD CONSTRAINT "CheckoutPickup_stationId_fkey" FOREIGN KEY ("stationId") REFERENCES "PickupStation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderPickup" ADD CONSTRAINT "OrderPickup_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderPickup" ADD CONSTRAINT "OrderPickup_stationId_fkey" FOREIGN KEY ("stationId") REFERENCES "PickupStation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerNotification" ADD CONSTRAINT "CustomerNotification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerNotification" ADD CONSTRAINT "CustomerNotification_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

