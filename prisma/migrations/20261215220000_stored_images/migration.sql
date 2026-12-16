-- CreateTable
CREATE TABLE "StoredImage" (
    "id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "publicId" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoredImage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StoredImage_url_key" ON "StoredImage"("url");

-- CreateIndex
CREATE UNIQUE INDEX "StoredImage_publicId_key" ON "StoredImage"("publicId");

-- CreateIndex
CREATE INDEX "StoredImage_sha256_idx" ON "StoredImage"("sha256");

