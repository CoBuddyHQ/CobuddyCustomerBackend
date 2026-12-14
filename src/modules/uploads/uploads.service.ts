import { Injectable, ForbiddenException, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { existsSync, createReadStream, readFileSync } from 'fs';
import { join } from 'path';
import type { Response } from 'express';

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Register a private upload so we know which customerId owns which filename.
   * Stores a DB binary copy when available so downloads survive ephemeral restarts.
   */
  async registerPrivateFile(
    customerId: string,
    filename: string,
    originalName: string,
    mimeType: string,
    buffer?: Buffer,
    size?: number,
  ): Promise<void> {
    await this.registerFile(customerId, filename, originalName, mimeType, true, buffer, size);
  }

  /**
   * Persist upload metadata + optional binary fallback into PostgreSQL.
   */
  async registerFile(
    customerId: string,
    filename: string,
    originalName: string,
    mimeType: string,
    isPrivate: boolean,
    buffer?: Buffer,
    size?: number,
  ): Promise<void> {
    const fileData = buffer ?? undefined;
    await this.prisma.customerUpload.upsert({
      where: { filename },
      create: {
        customerId,
        filename,
        originalName,
        mimeType,
        size: size ?? fileData?.length ?? null,
        data: fileData ? Uint8Array.from(fileData) : undefined,
        isPrivate,
      },
      update: {
        mimeType,
        size: size ?? fileData?.length ?? undefined,
        data: fileData ? Uint8Array.from(fileData) : undefined,
        isPrivate,
      },
    });
    this.logger.log(`[UPLOAD] Registered ${isPrivate ? 'private' : 'public'} file: ${filename} for customer: ${customerId}`);
  }

  /**
   * Read file buffer safely from disk when registering after diskStorage.
   */
  readDiskBufferSafe(filePath?: string): Buffer | undefined {
    if (!filePath || !existsSync(filePath)) return undefined;
    try {
      return readFileSync(filePath);
    } catch {
      return undefined;
    }
  }

  /**
   * Stream a public upload — checks local disk first and falls back to PostgreSQL blob storage.
   */
  async streamPublicFile(filename: string, res: Response, subdir: 'public' | 'profiles' = 'public'): Promise<void> {
    const sanitizedFilename = (filename || '').replace(/[^a-zA-Z0-9.\-_]/g, '');
    if (!sanitizedFilename) {
      throw new NotFoundException('Invalid filename');
    }

    const filePath = join(process.cwd(), 'uploads', subdir, sanitizedFilename);
    const record = await this.prisma.customerUpload
      .findUnique({ where: { filename: sanitizedFilename } })
      .catch(() => null);

    if (record?.isPrivate) {
      throw new ForbiddenException('Access denied to private document');
    }

    const ext = sanitizedFilename.split('.').pop()?.toLowerCase() || '';
    const fallbackMime: Record<string, string> = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      pdf: 'application/pdf',
      mp4: 'video/mp4',
      mov: 'video/quicktime',
    };
    const contentType = record?.mimeType || fallbackMime[ext] || 'application/octet-stream';

    if (existsSync(filePath)) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      createReadStream(filePath).pipe(res);
      return;
    }

    if (record?.data) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(Buffer.from(record.data));
      return;
    }

    throw new NotFoundException('Public upload not found');
  }

  /**
   * Stream a private file — enforces ownership: only the uploading customer may access it.
   */
  async streamPrivateFile(customerId: string, filename: string, res: Response): Promise<void> {
    const record = await this.prisma.customerUpload.findUnique({
      where: { filename },
    });

    if (!record) {
      throw new NotFoundException('Requested private document not found');
    }

    if (record.customerId !== customerId) {
      this.logger.warn(
        `[UPLOAD IDOR] customerId: ${customerId} tried to access file owned by: ${record.customerId} | filename: ${filename}`,
      );
      throw new ForbiddenException('Access denied to requested document');
    }

    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9.\-_]/g, '');
    const filePath = join(process.cwd(), 'uploads', 'private', sanitizedFilename);

    if (existsSync(filePath)) {
      res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
      createReadStream(filePath).pipe(res);
      return;
    }

    if (record.data) {
      res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
      res.send(Buffer.from(record.data));
      return;
    }

    throw new NotFoundException('File not found on disk');
  }
}
