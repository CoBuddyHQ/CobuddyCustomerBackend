import { filterChatMessage } from './chat-filter.util';

describe('filterChatMessage', () => {
  it('allows normal conversation text untouched', () => {
    const res = filterChatMessage('See you at Blue Tokai Cafe around 6 PM!');
    expect(res.allowed).toBe(true);
    expect(res.masked).toBe(false);
    expect(res.sanitizedText).toBe('See you at Blue Tokai Cafe around 6 PM!');
  });

  it('masks Indian mobile numbers, emails, and WhatsApp/Telegram invite links', () => {
    const res = filterChatMessage('Call me at +91 98765 43210 or mail test@example.com or wa.me/919876543210');
    expect(res.allowed).toBe(true);
    expect(res.masked).toBe(true);
    expect(res.sanitizedText).not.toContain('98765');
    expect(res.sanitizedText).not.toContain('test@example.com');
    expect(res.sanitizedText).not.toContain('wa.me/');
    expect(res.reasons).toEqual(
      expect.arrayContaining(['email_sharing', 'messaging_handle_link', 'phone_sharing']),
    );
  });

  it('blocks off-platform payment links, shortened phishing URLs, and violent threats', () => {
    expect(filterChatMessage('Pay here upi://pay?pa=scam@okaxis').allowed).toBe(false);
    expect(filterChatMessage('Open https://bit.ly/fake-link').allowed).toBe(false);
    expect(filterChatMessage('Send money or else').allowed).toBe(false);
  });
});
