-- Session revocation: bumping tokenVersion invalidates all refresh tokens issued earlier.
ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;
