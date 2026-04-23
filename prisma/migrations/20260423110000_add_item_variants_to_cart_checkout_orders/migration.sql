ALTER TABLE "CartItem"
ADD COLUMN "selectedSize" TEXT,
ADD COLUMN "selectedColor" TEXT;

ALTER TABLE "CheckoutItem"
ADD COLUMN "selectedSize" TEXT,
ADD COLUMN "selectedColor" TEXT;

ALTER TABLE "OrderItem"
ADD COLUMN "selectedSize" TEXT,
ADD COLUMN "selectedColor" TEXT;

DROP INDEX "CartItem_cartId_productId_key";

CREATE INDEX "CartItem_cartId_productId_idx" ON "CartItem"("cartId", "productId");
CREATE INDEX "CartItem_cartId_productId_selectedSize_selectedColor_idx"
ON "CartItem"("cartId", "productId", "selectedSize", "selectedColor");
