import * as crypto from 'crypto';
import type { Request, Response } from 'express';

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function resolveRequestId(request: Request & { requestId?: string }, response?: Response): string {
  if (request?.requestId && SAFE_REQUEST_ID_RE.test(request.requestId)) {
    if (response && !response.headersSent && typeof response.setHeader === 'function') {
      response.setHeader('x-request-id', request.requestId);
    }
    return request.requestId;
  }

  const headerVal =
    (typeof request?.headers?.['x-request-id'] === 'string' && request.headers['x-request-id'].trim()) ||
    (typeof request?.headers?.['x-correlation-id'] === 'string' && request.headers['x-correlation-id'].trim()) ||
    '';

  const id = SAFE_REQUEST_ID_RE.test(headerVal) ? headerVal : crypto.randomUUID();
  if (request && typeof request === 'object') {
    request.requestId = id;
  }
  if (response && !response.headersSent && typeof response.setHeader === 'function') {
    response.setHeader('x-request-id', id);
  }
  return id;
}
