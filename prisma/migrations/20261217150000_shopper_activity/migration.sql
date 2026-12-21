-- CreateEnum
CREATE TYPE "ActivityKind" AS ENUM ('VIEW', 'SEARCH', 'CATEGORY');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "personalisationConsentAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ShopperActivity" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "ActivityKind" NOT NULL,
    "productId" TEXT,
    "categoryId" TEXT,
    "term" VARCHAR(60),
    "occurredAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopperActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShopperActivity_userId_kind_occurredAt_idx" ON "ShopperActivity"("userId", "kind", "occurredAt");

-- CreateIndex
CREATE INDEX "ShopperActivity_occurredAt_idx" ON "ShopperActivity"("occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "ShopperActivity_userId_kind_productId_key" ON "ShopperActivity"("userId", "kind", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "ShopperActivity_userId_kind_categoryId_key" ON "ShopperActivity"("userId", "kind", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "ShopperActivity_userId_kind_term_key" ON "ShopperActivity"("userId", "kind", "term");

-- AddForeignKey
ALTER TABLE "ShopperActivity" ADD CONSTRAINT "ShopperActivity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopperActivity" ADD CONSTRAINT "ShopperActivity_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopperActivity" ADD CONSTRAINT "ShopperActivity_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

