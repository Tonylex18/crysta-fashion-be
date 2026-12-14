import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

// Ensure uploads directory exists (backend/uploads)
const uploadsDir = path.join(__dirname, '../../../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB per file
const MAX_FILES_PER_REQUEST = 11; // 1 main image + up to 10 gallery images

// Only these image types are accepted. The extension on disk comes from this map,
// never from the client's filename.
const ALLOWED_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

// Saved under a random server-generated name: the client's filename is never used on disk,
// so there is no path traversal, overwriting or script-extension trickery.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (_req, file, cb) => {
    cb(null, `${Date.now()}-${crypto.randomUUID()}${ALLOWED_TYPES[file.mimetype]}`);
  },
});

const fileFilter: multer.Options['fileFilter'] = (_req, file, cb) => {
  const extension = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_TYPES[file.mimetype] && ALLOWED_EXTENSIONS.has(extension)) {
    return cb(null, true);
  }
  cb(new UploadValidationError('Only JPEG, PNG and WebP images are allowed'));
};

const multerInstance = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: MAX_FILES_PER_REQUEST,
    fields: 50,
    fieldSize: 1024 * 1024,
  },
});

class UploadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadValidationError';
  }
}

/** The declared MIME type can be faked, so check the file's actual leading bytes too. */
const hasImageSignature = (filePath: string, mimetype: string) => {
  const header = Buffer.alloc(12);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, header, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }

  switch (mimetype) {
    case 'image/jpeg':
      return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    case 'image/png':
      return header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/webp':
      return header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP';
    default:
      return false;
  }
};

const collectFiles = (req: Request): Express.Multer.File[] => {
  if (req.file) return [req.file];
  if (Array.isArray(req.files)) return req.files;
  if (req.files) return Object.values(req.files).flat();
  return [];
};

const removeFiles = (files: Express.Multer.File[]) => {
  for (const file of files) {
    fs.promises.unlink(file.path).catch(() => undefined);
  }
};

const uploadErrorMessage = (error: unknown) => {
  if (error instanceof multer.MulterError) {
    switch (error.code) {
      case 'LIMIT_FILE_SIZE':
        return 'Each image must be 5 MB or smaller';
      case 'LIMIT_FILE_COUNT':
      case 'LIMIT_UNEXPECTED_FILE':
        return 'Too many files, or an unexpected file field';
      default:
        return 'Invalid upload';
    }
  }
  if (error instanceof UploadValidationError) return error.message;
  return null;
};

/** Runs multer, then rejects (and deletes) any file whose content isn't really an image. */
const withValidation = (handler: RequestHandler): RequestHandler[] => [
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, (error?: unknown) => {
      if (!error) return next();
      removeFiles(collectFiles(req));
      const message = uploadErrorMessage(error);
      if (message) {
        return res.status(400).json({ success: false, message });
      }
      return next(error);
    });
  },
  (req: Request, res: Response, next: NextFunction) => {
    const files = collectFiles(req);
    try {
      const allValid = files.every((file) => hasImageSignature(file.path, file.mimetype));
      if (!allValid) {
        removeFiles(files);
        return res.status(400).json({ success: false, message: 'Uploaded file is not a valid image' });
      }
    } catch (error) {
      removeFiles(files);
      return next(error);
    }
    next();
  },
];

const imageUpload = {
  single: (fieldName: string) => withValidation(multerInstance.single(fieldName)),
  fields: (fields: multer.Field[]) => withValidation(multerInstance.fields(fields)),
};

export default { upload: imageUpload, uploadFiles: imageUpload };
