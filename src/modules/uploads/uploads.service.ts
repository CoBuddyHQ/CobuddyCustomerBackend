import { Injectable, ForbiddenException, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { existsSync, createReadStream, readFileSync, promises as fsPromises } from 'fs';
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
  private isMissingColumnError(err: any): boolean {
    return (
      err?.code === 'P2022' ||
      /does not exist|column .* does not exist/i.test(String(err?.message || ''))
    );
  }

  async registerFile(
    customerId: string,
    filename: string,
    originalName: string,
    mimeType: string,
    isPrivate: boolean,
    buffer?: Buffer,
    size?: number,
  ): Promise<void> {
    const fileData = buffer ? Uint8Array.from(buffer) : undefined;
    try {
      await this.prisma.customerUpload.upsert({
        where: { filename },
        create: {
          customerId,
          filename,
          originalName,
          mimeType,
          size: size ?? fileData?.byteLength ?? null,
          data: fileData as any,
          isPrivate,
        },
        update: {
          mimeType,
          size: size ?? fileData?.byteLength ?? undefined,
          data: fileData as any,
          isPrivate,
        },
      });
    } catch (err: any) {
      if (!this.isMissingColumnError(err)) throw err;
      this.logger.warn(`customer_uploads binary fallback columns unavailable; saving metadata only for ${filename}.`);
      await this.prisma.customerUpload.upsert({
        where: { filename },
        create: { customerId, filename, originalName, mimeType, isPrivate },
        update: { mimeType, isPrivate },
      });
    }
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

  async readDiskBufferAsync(filePath?: string): Promise<Buffer | undefined> {
    if (!filePath) return undefined;
    try {
      return await fsPromises.readFile(filePath);
    } catch {
      return undefined;
    }
  }

  /**
   * Stream a public upload — fetches lightweight metadata ONLY (never pulls BYTEA blob when disk copy exists)
   * and sets strong ETag + immutable Cache-Control headers for CDN/mobile caching.
   */
  async streamPublicFile(filename: string, res: Response, subdir: 'public' | 'profiles' = 'public'): Promise<void> {
    const sanitizedFilename = (filename || '').replace(/[^a-zA-Z0-9.\-_]/g, '');
    if (!sanitizedFilename) {
      throw new NotFoundException('Invalid filename');
    }

    const filePath = join(process.cwd(), 'uploads', subdir, sanitizedFilename);
    let meta = await this.prisma.customerUpload
      .findUnique({
        where: { filename: sanitizedFilename },
        select: { isPrivate: true, mimeType: true, size: true, createdAt: true },
      })
      .catch(() => null);
    if (!meta) {
      meta = await this.prisma.customerUpload
        .findUnique({
          where: { filename: sanitizedFilename },
          select: { isPrivate: true, mimeType: true, createdAt: true },
        })
        .then((row: any) => (row ? { ...row, size: null } : null))
        .catch(() => null);
    }

    if (meta?.isPrivate) {
      throw new ForbiddenException('Access denied to private document');
    }

    const ext = sanitizedFilename.split('.').pop()?.toLowerCase() || '';
    const fallbackMime: Record<string, string> = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      jfif: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      pdf: 'application/pdf',
      mp4: 'video/mp4',
      mov: 'video/quicktime',
    };
    const contentType = meta?.mimeType || fallbackMime[ext] || 'application/octet-stream';
    const createdAtMs =
      meta?.createdAt instanceof Date
        ? meta.createdAt.getTime()
        : meta?.createdAt
          ? new Date(meta.createdAt as any).getTime()
          : 0;
    const safeCreatedAtMs = Number.isFinite(createdAtMs) ? createdAtMs : 0;
    const etag = meta ? `W/"${sanitizedFilename}-${meta.size ?? 0}-${safeCreatedAtMs}"` : undefined;
    if (etag) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      const ifNoneMatchRaw = String((res.req as any)?.headers?.['if-none-match'] || '').trim();
      const matched = ifNoneMatchRaw
        .split(',')
        .map((part) => part.trim())
        .some((part) => part === etag || part === etag.replace(/^W\//, '') || `W/${part}` === etag);
      if (matched) {
        res.status(304).end();
        return;
      }
    }

    const reqMethod = String((res.req as any)?.method || 'GET').toUpperCase();
    const hasDiskFile = await fsPromises
      .access(filePath)
      .then(() => true)
      .catch(() => false);
    if (hasDiskFile) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (reqMethod === 'HEAD') {
        if (meta?.size) res.setHeader('Content-Length', String(meta.size));
        res.status(200).end();
        return;
      }
      createReadStream(filePath).pipe(res);
      return;
    }

    if (reqMethod === 'HEAD' && meta) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (meta.size) res.setHeader('Content-Length', String(meta.size));
      res.status(200).end();
      return;
    }

    const blob = await this.prisma.customerUpload
      .findUnique({
        where: { filename: sanitizedFilename },
        select: { data: true },
      })
      .catch(() => null);
    if (blob?.data) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(Buffer.from(blob.data));
      return;
    }

    throw new NotFoundException('Public upload not found');
  }

  /**
   * Stream a private file — enforces ownership using lightweight metadata query first.
   */
  async streamPrivateFile(customerId: string, filename: string, res: Response): Promise<void> {
    const meta = await this.prisma.customerUpload.findUnique({
      where: { filename },
      select: { customerId: true, mimeType: true },
    });

    if (!meta) {
      throw new NotFoundException('Requested private document not found');
    }

    if (meta.customerId !== customerId) {
      this.logger.warn(
        `[UPLOAD IDOR] customerId: ${customerId} tried to access file owned by: ${meta.customerId} | filename: ${filename}`,
      );
      throw new ForbiddenException('Access denied to requested document');
    }

    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9.\-_]/g, '');
    const filePath = join(process.cwd(), 'uploads', 'private', sanitizedFilename);
    const hasDiskFile = await fsPromises
      .access(filePath)
      .then(() => true)
      .catch(() => false);

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');

    if (hasDiskFile) {
      createReadStream(filePath).pipe(res);
      return;
    }

    const blob = await this.prisma.customerUpload.findUnique({
      where: { filename },
      select: { data: true },
    });
    if (blob?.data) {
      res.send(Buffer.from(blob.data));
      return;
    }

    throw new NotFoundException('File not found on disk');
  }
}
