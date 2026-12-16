import { sha256Of, storedImageHashes } from "../storage/image-storage";

// Every upload gets a random public_id, so the same photo sent twice gets two different
// URLs. Compare by content (SHA-256) instead and drop the repeats before uploading.
// Existing images are compared using the hash recorded when they were uploaded; legacy
// /uploads images have no recorded hash and are never treated as duplicates.

type ExistingImages = { imageUrl?: string | null; images?: string[] | null };

/**
 * Removes gallery uploads that repeat the main image, each other, or an image the product
 * already has. Also returns which existing gallery URLs repeat a newly uploaded main image.
 */
export const dedupeProductUploads = async (
  main: Express.Multer.File | undefined,
  gallery: Express.Multer.File[],
  existing: ExistingImages = {}
) => {
  const existingGallery = existing.images || [];
  const stored = await storedImageHashes([existing.imageUrl, ...existingGallery]);

  const mainHash = main ? sha256Of(main.buffer) : (existing.imageUrl && stored.get(existing.imageUrl)) || null;
  const existingHashes = existingGallery.map((url) => stored.get(url) ?? null);
  const existingGalleryDuplicatingMain = mainHash
    ? existingGallery.filter((_, i) => existingHashes[i] === mainHash)
    : [];

  const seen = new Set<string>(existingHashes.filter((h): h is string => Boolean(h)));
  if (mainHash) seen.add(mainHash);

  const kept: Express.Multer.File[] = [];
  let droppedCount = 0;
  for (const file of gallery) {
    const hash = sha256Of(file.buffer);
    if (seen.has(hash)) {
      droppedCount++;
      continue;
    }
    seen.add(hash);
    kept.push(file);
  }

  return { gallery: kept, droppedCount, existingGalleryDuplicatingMain };
};
