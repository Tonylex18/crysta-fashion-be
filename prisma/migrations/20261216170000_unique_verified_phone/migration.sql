-- A verified phone number belongs to one account. Unverified duplicates are allowed, so a
-- typo or a shared family number never blocks signup; only verification is exclusive.
-- Hand-written: Prisma's schema can't express a partial index. See the note on User.phone.
CREATE UNIQUE INDEX "User_phone_verified_key" ON "User"("phone") WHERE "phoneVerifiedAt" IS NOT NULL;
