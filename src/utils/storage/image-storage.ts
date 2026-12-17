import crypto from "crypto";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { ENV } from "../../config/env";
import { prisma } from "../prisma";

// The only module that talks to Cloudinary. Product and Category rows store the image's
// secure_url; the StoredImage table maps that URL to its public_id (to delete it) and a
// SHA-256 of the bytes (to spot duplicate uploads). Old local "/uploads/..." URLs have no
// StoredImage row and are left alone by every function here.

const ROOT_FOLDER = "crysta";
export type ImageFolder = "products" | "categories" | "content";

export class ImageStorageError extends Error {
	constructor(
		message: string,
		readonly status: 502 | 503,
	) {
		super(message);
		this.name = "ImageStorageError";
	}
}

let configured = false;
const ensureConfigured = () => {
	if (configured) return;
	const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = ENV;
	if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
		throw new ImageStorageError("Image storage is not configured", 503);
	}
	cloudinary.config({
		cloud_name: CLOUDINARY_CLOUD_NAME,
		api_key: CLOUDINARY_API_KEY,
		api_secret: CLOUDINARY_API_SECRET,
		secure: true,
	});
	configured = true;
};

export const sha256Of = (buffer: Buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

export type StoredImageRef = { url: string; publicId: string; sha256: string };

/** Uploads one image buffer under crysta/<folder>/<random uuid> and records it. */
export const uploadImage = async (file: Express.Multer.File, folder: ImageFolder): Promise<StoredImageRef> => {
	ensureConfigured();
	let result: UploadApiResponse;
	try {
		result = await new Promise<UploadApiResponse>((resolve, reject) => {
			cloudinary.uploader
				.upload_stream(
					{
						folder: `${ROOT_FOLDER}/${folder}`,
						public_id: crypto.randomUUID(),
						resource_type: "image",
						overwrite: false,
					},
					(error, response) => (error || !response ? reject(error ?? new Error("Empty upload response")) : resolve(response)),
				)
				.end(file.buffer);
		});
	} catch (error) {
		console.error("Cloudinary upload failed:", (error as Error)?.message);
		throw new ImageStorageError("Image upload failed, please try again", 502);
	}

	const ref = { url: result.secure_url, publicId: result.public_id, sha256: sha256Of(file.buffer) };
	try {
		await prisma.storedImage.create({ data: ref });
	} catch (error) {
		await destroyQuietly(ref.publicId);
		throw error;
	}
	return ref;
};

/** Uploads several images; if any fails, the ones already uploaded are removed again. */
export const uploadImages = async (files: Express.Multer.File[], folder: ImageFolder) => {
	const settled = await Promise.allSettled(files.map((file) => uploadImage(file, folder)));
	const uploaded = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
	const failure = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
	if (failure) {
		await deleteImagesByUrl(uploaded.map((ref) => ref.url));
		throw failure.reason;
	}
	return uploaded;
};

const destroyQuietly = async (publicId: string) => {
	try {
		await cloudinary.uploader.destroy(publicId, { resource_type: "image", invalidate: true });
		return true;
	} catch (error) {
		console.error("Cloudinary delete failed:", publicId, (error as Error)?.message);
		return false;
	}
};

/** Deletes one image from Cloudinary by public_id and forgets it. Best effort; never throws. */
export const deleteImageByPublicId = async (publicId: string) => {
	ensureConfigured();
	if (!(await destroyQuietly(publicId))) return false;
	await prisma.storedImage.deleteMany({ where: { publicId } });
	return true;
};

const isStillReferenced = async (url: string) => {
	const [products, categories] = await Promise.all([
		prisma.product.count({ where: { OR: [{ imageUrl: url }, { images: { has: url } }] } }),
		prisma.category.count({ where: { imageUrl: url } }),
	]);
	return products + categories > 0;
};

/**
 * Deletes images that are no longer used. Call it after the database change. URLs we didn't
 * upload (legacy /uploads paths, external links) and URLs another product or category still
 * uses are skipped. Best effort: failures are logged, never thrown, so the request still succeeds.
 */
export const deleteImagesByUrl = async (urls: Array<string | null | undefined>) => {
	const unique = [...new Set(urls.filter((url): url is string => Boolean(url)))];
	if (unique.length === 0) return { deleted: 0 };
	const stored = await prisma.storedImage.findMany({ where: { url: { in: unique } } });
	if (stored.length === 0) return { deleted: 0 };

	try {
		ensureConfigured();
	} catch {
		console.error("Image storage is not configured; leaving", stored.length, "image(s) in Cloudinary");
		return { deleted: 0 };
	}

	let deleted = 0;
	for (const image of stored) {
		try {
			if (await isStillReferenced(image.url)) continue;
			if (await deleteImageByPublicId(image.publicId)) deleted++;
		} catch (error) {
			console.error("Image cleanup failed:", image.publicId, (error as Error)?.message);
		}
	}
	return { deleted };
};

/** Content hashes of images we stored, keyed by URL (legacy URLs are absent). */
export const storedImageHashes = async (urls: Array<string | null | undefined>) => {
	const list = urls.filter((url): url is string => Boolean(url));
	if (list.length === 0) return new Map<string, string>();
	const rows = await prisma.storedImage.findMany({ where: { url: { in: list } }, select: { url: true, sha256: true } });
	return new Map(rows.map((row) => [row.url, row.sha256]));
};

/** Runs a database write; if it fails, deletes the images just uploaded for it so none are orphaned. */
export const withUploadCleanup = async <T>(uploaded: Array<{ url: string }>, write: () => Promise<T>): Promise<T> => {
	try {
		return await write();
	} catch (error) {
		await deleteImagesByUrl(uploaded.map((ref) => ref.url));
		throw error;
	}
};
