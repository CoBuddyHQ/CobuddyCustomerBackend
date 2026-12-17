import {
  Controller,
  Post,
  Get,
  Param,
  Res,
  Req,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, openSync, readSync, closeSync, unlinkSync } from 'fs';
import type { Response } from 'express';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { UploadsService } from './uploads.service';

// ── ALLOWED TYPES ──────────────────────────────────────────────────────────────
const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
  'video/mp4',
  'video/quicktime',
];

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
};

const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.jfif', '.png', '.webp', '.pdf', '.mp4', '.mov'];

function detectMagicMime(filePath: string): string | null {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const bytesRead = readSync(fd, buf, 0, 16, 0);
      const header = buf.subarray(0, bytesRead);
      if (header.length < 4) return null;
      if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg';
      if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) return 'image/png';
      if (
        header.length >= 12 &&
        header.toString('ascii', 0, 4) === 'RIFF' &&
        header.toString('ascii', 8, 12) === 'WEBP'
      ) {
        return 'image/webp';
      }
      if (header.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
      if (header.length >= 8 && header.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
      return null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function buildPublicOrigin(req: any): string {
  const configuredBase = (process.env.PUBLIC_MEDIA_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configuredBase) return configuredBase;

  const forwardedHost = req?.headers?.['x-forwarded-host'];
  const rawHost =
    typeof forwardedHost === 'string' && forwardedHost.trim()
      ? forwardedHost.split(',')[0].trim()
      : req?.get?.('host') || '';
  if (!rawHost) return '';

  const isLocalHost =
    /^(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(rawHost) ||
    /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(rawHost);
  const protoHeader = req?.headers?.['x-forwarded-proto'];
  const rawProto =
    typeof protoHeader === 'string' && protoHeader.trim()
      ? protoHeader.split(',')[0].trim().toLowerCase()
      : (req?.protocol || 'https').toLowerCase();
  const proto = isLocalHost ? rawProto : 'https';
  return `${proto}://${rawHost}`;
}

// Ensure upload directories exist
['./uploads/public', './uploads/private'].forEach((dir) => {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
});

@ApiTags('Uploads')
@ApiBearerAuth('customer-jwt')
@UseGuards(JwtAuthGuard)
@Controller('uploads')
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Post()
  @ApiOperation({ summary: 'Secure file upload with MIME magic-byte verification and persistent DB fallback' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (req: any, file: any, cb: any) => {
          const isPrivate = req.query?.isPrivate === 'true';
          cb(null, isPrivate ? './uploads/private' : './uploads/public');
        },
        filename: (req: any, file: any, cb: any) => {
          const rawExt = extname(file.originalname || '').toLowerCase();
          const mime = (file.mimetype || '').toLowerCase();
          const ext = ALLOWED_EXTENSIONS.includes(rawExt) ? rawExt : MIME_TO_EXT[mime] || '.jpg';
          cb(null, `${randomUUID()}${ext}`);
        },
      }),
      limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
      fileFilter: (req: any, file: any, cb: any) => {
        const mime = (file.mimetype || '').toLowerCase();
        const rawExt = extname(file.originalname || '').toLowerCase();
        const extValid = !rawExt || ALLOWED_EXTENSIONS.includes(rawExt);
        if (!ALLOWED_MIME_TYPES.includes(mime) || !extValid) {
          return cb(
            new BadRequestException(
              `Unsupported file format (${file.mimetype}). Allowed: JPG, PNG, WEBP, PDF, MP4`,
            ),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadFile(
    @UploadedFile() file: Express.Multer.File,
    @CurrentCustomer() customer: any,
    @Query('isPrivate') isPrivate?: string,
    @Req() req?: any,
  ) {
    if (!file) {
      throw new BadRequestException('No file provided or invalid file format');
    }

    // Verify actual file magic bytes (accept image family mismatches like Android PNG saved with .jpg name)
    const detectedMime = detectMagicMime(file.path);
    const declaredMime = (file.mimetype || '').toLowerCase() === 'image/jpg' ? 'image/jpeg' : (file.mimetype || '').toLowerCase();
    const isImagePair = Boolean(detectedMime?.startsWith('image/') && declaredMime.startsWith('image/'));
    const isVideoPair = Boolean(detectedMime?.startsWith('video/') && declaredMime.startsWith('video/'));
    const isExactMatch = detectedMime === declaredMime;

    if (!detectedMime || (!isExactMatch && !isImagePair && !isVideoPair)) {
      try {
        unlinkSync(file.path);
      } catch { /* ignore */ }
      throw new BadRequestException(
        'File content does not match declared type. Upload rejected.',
      );
    }

    const effectiveMime = detectedMime || declaredMime;
    const isPriv = isPrivate === 'true';
    const fileBuffer = await this.uploadsService.readDiskBufferAsync(file.path);

    // Persist upload metadata + binary fallback for both private and public uploads so Azure restarts never lose images.
    await this.uploadsService.registerFile(
      customer.id,
      file.filename,
      file.originalname || file.filename,
      effectiveMime,
      isPriv,
      fileBuffer,
      file.size,
    );

    const relativeUrl = isPriv
      ? `/api/v1/uploads/private/${file.filename}`
      : `/uploads/public/${file.filename}`;

    let resolvedUrl = relativeUrl;
    if (!isPriv) {
      const origin = buildPublicOrigin(req);
      if (origin) {
        resolvedUrl = `${origin}${relativeUrl}`;
      }
    }

    return {
      filename: file.filename,
      originalName: file.originalname || file.filename,
      mimetype: effectiveMime,
      size: file.size,
      isPrivate: isPriv,
      url: resolvedUrl,
    };
  }

  @Get('private/:filename')
  @ApiOperation({ summary: 'Authenticated streaming endpoint for private KYC & Incident files — ownership enforced' })
  async getPrivateFile(
    @Param('filename') filename: string,
    @CurrentCustomer() customer: any,
    @Res() res: Response,
  ) {
    await this.uploadsService.streamPrivateFile(customer.id, filename, res);
  }
}
