/**
 * CoBuddy Customer Backend — Automatic Chat Safety Filter
 *
 * - Masks off-platform personal contact details (Indian mobile numbers, emails,
 *   WhatsApp/Telegram invite links) so conversations stay safe on-platform.
 * - Blocks obvious payment-scam links (upi://pay, shorteners) and explicit
 *   violent threat phrases.
 * - Never logs raw message text / PII.
 */

export interface ChatFilterResult {
  allowed: boolean;
  sanitizedText: string;
  flagged: boolean;
  masked: boolean;
  reasons: string[];
  blockMessage?: string;
}

const BLOCKED_PATTERNS: Array<{ reason: string; regex: RegExp; message: string }> = [
  {
    reason: 'off_platform_payment_link',
    regex: /\bupi:\/\/pay\b/i,
    message: 'Off-platform payment links are blocked. Use CoBuddy checkout only.',
  },
  {
    reason: 'suspicious_short_link',
    regex: /\b(?:https?:\/\/)?(?:bit\.ly|tinyurl\.com|cutt\.ly|rb\.gy)\/\S+/i,
    message: 'Shortened external links are blocked for safety. Share a plain description instead.',
  },
  {
    reason: 'threat_or_extortion',
    regex: /\b(?:i will kill you|kill yourself|leak your (?:nudes|photos)|send money or else|blackmail)\b/i,
    message: 'This message violates CoBuddy safety guidelines and could not be sent.',
  },
];

const MASK_PATTERNS: Array<{ reason: string; regex: RegExp; replacement: string }> = [
  {
    reason: 'email_sharing',
    regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
    replacement: '[email hidden for safety]',
  },
  {
    reason: 'messaging_handle_link',
    regex: /\b(?:https?:\/\/)?(?:wa\.me|api\.whatsapp\.com|t\.me|telegram\.me)\/\S+/gi,
    replacement: '[external contact hidden for safety]',
  },
  {
    reason: 'phone_sharing',
    regex: /(?:\+?91[\s\-]?)?[6-9]\d{4}[\s\-]?\d{5}\b/g,
    replacement: '[phone hidden for safety]',
  },
];

export function filterChatMessage(rawText?: string | null): ChatFilterResult {
  const input = typeof rawText === 'string' ? rawText.trim() : '';
  if (!input) {
    return { allowed: true, sanitizedText: '', flagged: false, masked: false, reasons: [] };
  }

  for (const rule of BLOCKED_PATTERNS) {
    if (rule.regex.test(input)) {
      return {
        allowed: false,
        sanitizedText: input,
        flagged: true,
        masked: false,
        reasons: [rule.reason],
        blockMessage: rule.message,
      };
    }
  }

  let sanitized = input;
  let masked = false;
  const reasons: string[] = [];

  for (const rule of MASK_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(sanitized)) {
      rule.regex.lastIndex = 0;
      sanitized = sanitized.replace(rule.regex, rule.replacement);
      masked = true;
      if (!reasons.includes(rule.reason)) reasons.push(rule.reason);
    }
  }

  return {
    allowed: true,
    sanitizedText: sanitized,
    flagged: masked,
    masked,
    reasons,
  };
}
