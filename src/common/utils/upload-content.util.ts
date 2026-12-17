import { BadRequestException } from '@nestjs/common';
import { openSync, readSync, closeSync, unlinkSync } from 'fs';
import { extname } from 'path';

const ALLOWED_FORMATS: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg', '.jfif'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
  'video/mp4': ['.mp4'],
  'video/quicktime': ['.mov'],
};

const ALL_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.webp']);

function readHeaderBytes(file: Express.Multer.File, maxBytes = 16): Buffer {
  if (file.buffer) {
    return file.buffer.subarray(0, maxBytes);
  }
  if (!file.path) return Buffer.alloc(0);
  const fd = openSync(file.path, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export function detectMagicMimeFromHeader(bytes: Buffer): string | null {
  if (bytes.length < 4) return null;
  const hex = bytes.subarray(0, 8).toString('hex');
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex === '89504e470d0a1a0a') return 'image/png';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  if (bytes.length >= 8 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  return null;
}

export function validateUpload(file: Express.Multer.File | undefined, imagesOnly = false): void {
  if (!file) throw new BadRequestException('A file is required');
  const rawMime = String(file.mimetype || '').trim().toLowerCase();
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const ext = extname(file.originalname || '').toLowerCase();

  // Read ONLY the first 16 bytes — never load multi-MB disk uploads into RAM for magic-byte checks.
  const header = readHeaderBytes(file, 16);
  const detected = detectMagicMimeFromHeader(header);

  const isImagePair = Boolean(detected?.startsWith('image/') && mime.startsWith('image/'));
  const isVideoPair = Boolean(detected?.startsWith('video/') && mime.startsWith('video/'));
  const contentMatchesDeclared = Boolean(detected && (detected === mime || isImagePair || isVideoPair));

  const extMatchesFamily =
    !ext
      ? Boolean(detected) // Android content:// URIs sometimes omit file extensions
      : isImagePair
        ? ALL_IMAGE_EXTS.has(ext)
        : Boolean(ALLOWED_FORMATS[mime]?.includes(ext));

  let valid = Boolean(ALLOWED_FORMATS[mime]) && contentMatchesDeclared && extMatchesFamily;
  if (imagesOnly && (!mime.startsWith('image/') || !detected?.startsWith('image/'))) {
    valid = false;
  }

  if (!valid) {
    if (file.path) {
      try { unlinkSync(file.path); } catch { /* Already removed. */ }
    }
    throw new BadRequestException('File extension, media type and content must match');
  }
}
