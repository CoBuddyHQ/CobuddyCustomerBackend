import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeId(value: unknown): string {
  const s = String(value || '').trim();
  return /^[a-zA-Z0-9_-]{1,80}$/.test(s) ? s : '';
}

/**
 * Stateless HTTPS return trampoline for Cashfree DigiLocker V2.
 * Cashfree requires an HTTPS redirect_url; this bounces users cleanly back
 * into the CoBuddy Customer app via cobuddy://kyc/customer-return without
 * reading, storing, or logging any Aadhaar data.
 */
@ApiTags('KYC')
@Controller('kyc/digilocker')
export class DigiLockerReturnController {
  @Get('return')
  @ApiOperation({ summary: 'Redirect from Cashfree DigiLocker back into CoBuddy Customer app' })
  renderReturn(
    @Query('verification_id') verificationIdRaw: string,
    @Query('verificationId') verificationIdAlt: string,
    @Res() res: Response,
  ) {
    const vid = sanitizeId(verificationIdRaw || verificationIdAlt);
    const deepLink = vid
      ? `cobuddy://kyc/customer-return?verificationId=${encodeURIComponent(vid)}`
      : 'cobuddy://kyc/customer-return';
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Return to KoBuddy</title></head><body style="background:#0B0E17;color:#F8FAFC;font-family:-apple-system,Segoe UI,Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;text-align:center;margin:0"><div style="max-width:380px;width:100%;background:#131929;border:1px solid rgba(212,175,55,0.4);border-radius:18px;padding:24px"><h2 style="color:#D4AF37;margin:0 0 10px">DigiLocker Step Complete</h2><p style="color:#CBD5E1;font-size:14px;line-height:1.5;margin:0 0 18px">Tap below to return to KoBuddy Customer and check your authoritative verification status.</p><a href="${escapeHtml(deepLink)}" style="display:inline-block;background:#D4AF37;color:#0B0E17;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:999px">Return to KoBuddy</a></div><script>setTimeout(function(){window.location.href=${JSON.stringify(deepLink)};},300);</script></body></html>`;
    return res.type('text/html; charset=utf-8').send(html);
  }
}
