import crypto from "crypto";
import fs from "fs/promises";
import path from "path";

// Uploads are stored under random names, so the same photo sent twice gets two
// different URLs. Compare by content (SHA-256) instead and drop the repeats.

const uploadsDir = path.join(__dirname, "../../../uploads");

const hashFile = async (filePath: string): Promise<string | null> => {
  try {
    return crypto.createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
  } catch {
    return null;
  }
};

// Only files in our own uploads folder can be hashed; anything else (or a
// missing file) returns null and is never treated as a duplicate.
const hashStoredImage = (url?: string | null) => {
  if (!url) return Promise.resolve(null);
  let pathname: string;
  try {
    pathname = new URL(url, "http://local").pathname;
  } catch {
    return Promise.resolve(null);
  }
  if (!pathname.startsWith("/uploads/")) return Promise.resolve(null);
  return hashFile(path.join(uploadsDir, path.basename(pathname)));
};

const discard = (files: Express.Multer.File[]) =>
  Promise.all(files.map((file) => fs.unlink(file.path).catch(() => undefined)));

type ExistingImages = { imageUrl?: string | null; images?: string[] | null };

/**
 * Removes gallery uploads that repeat the main image, each other, or an image
 * the product already has. Dropped uploads are deleted from disk.
 * Also returns which existing gallery URLs repeat a newly uploaded main image.
 */
export const dedupeProductUploads = async (
  main: Express.Multer.File | undefined,
  gallery: Express.Multer.File[],
  existing: ExistingImages = {}
) => {
  const mainHash = main ? await hashFile(main.path) : await hashStoredImage(existing.imageUrl);

  const existingGallery = existing.images || [];
  const existingHashes = await Promise.all(existingGallery.map((url) => hashStoredImage(url)));
  const existingGalleryDuplicatingMain = mainHash
    ? existingGallery.filter((_, i) => existingHashes[i] === mainHash)
    : [];

  const seen = new Set<string>(existingHashes.filter((h): h is string => Boolean(h)));
  if (mainHash) seen.add(mainHash);

  const kept: Express.Multer.File[] = [];
  const dropped: Express.Multer.File[] = [];
  for (const file of gallery) {
    const hash = await hashFile(file.path);
    if (hash && seen.has(hash)) {
      dropped.push(file);
      continue;
    }
    if (hash) seen.add(hash);
    kept.push(file);
  }
  await discard(dropped);

  return { gallery: kept, droppedCount: dropped.length, existingGalleryDuplicatingMain };
};
