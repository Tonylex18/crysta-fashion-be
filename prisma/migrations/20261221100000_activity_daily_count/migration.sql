-- CreateTable
CREATE TABLE "ActivityDailyCount" (
    "day" DATE NOT NULL,
    "kind" "ActivityKind" NOT NULL,
    "key" VARCHAR(60) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ActivityDailyCount_pkey" PRIMARY KEY ("day","kind","key")
);

-- CreateIndex
CREATE INDEX "ActivityDailyCount_kind_day_idx" ON "ActivityDailyCount"("kind", "day");

