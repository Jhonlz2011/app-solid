import { describe, expect, it, spyOn } from 'bun:test';
import { createHmac } from 'node:crypto';
import { emailService, escapeHtml, verifyResendWebhook } from '../src/core/email';

function signStandardWebhook(payload: string, secret: string, msgId: string, timestamp: string): string {
  const rawSecret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const key = Buffer.from(rawSecret, 'base64');
  const signature = createHmac('sha256', key)
    .update(`${msgId}.${timestamp}.${payload}`)
    .digest('base64');
  return `v1,${signature}`;
}

describe('Email XSS escaping & Resend v6 native webhook verification (no svix)', () => {
  it('escapes all dangerous HTML characters in escapeHtml()', () => {
    const xss = `<script>alert("xss" & 'pwnd')</script>`;
    expect(escapeHtml(xss)).toBe('&lt;script&gt;alert(&quot;xss&quot; &amp; &#039;pwnd&#039;)&lt;/script&gt;');
  });

  it('escapes untrusted inputs and generates plain-text fallback across email templates', async () => {
    const captured: Array<{ to: string; subject: string; html: string; text?: string }> = [];
    const sendSpy = spyOn(emailService, 'sendEmail').mockImplementation(
      async (to: string, subject: string, html: string, text?: string) => {
        captured.push({ to, subject, html, text });
        return { id: 'test-mock-id' };
      },
    );

    try {
      await emailService.sendOrganizationInvitationEmail('victim@example.com', {
        companyName: `Acme <script>alert(1)</script>`,
        inviteUrl: `https://zelys.app/invite?t=1" onclick="alert(2)`,
        roleNames: [`<img src=x onerror=alert(3)>`, 'Contador'],
        userName: `<b>Ana</b>`,
        inviterName: `Carlos <svg onload=alert(4)>`,
      });

      expect(captured).toHaveLength(1);
      const { html, text } = captured[0];
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img src=x');
      expect(html).not.toContain('<svg onload');
      expect(html).not.toContain('<b>Ana</b>');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).toContain('&lt;img src=x onerror=alert(3)&gt;');
      expect(html).toContain('&quot; onclick=&quot;alert(2)');
      expect(text).toBeDefined();
      expect(text).toContain('https://zelys.app/invite');
    } finally {
      sendSpy.mockRestore();
    }
  });

  it('renders Gmail/Outlook-safe transactional email layout with CDN PNG logo and no inline SVG', async () => {
    const captured: Array<{ to: string; subject: string; html: string; text?: string }> = [];
    const sendSpy = spyOn(emailService, 'sendEmail').mockImplementation(
      async (to: string, subject: string, html: string, text?: string) => {
        captured.push({ to, subject, html, text });
        return { id: 'test-logo-email' };
      },
    );

    try {
      await emailService.sendVerificationEmail(
        'nuevo@empresa.ec',
        'https://acme.zelys.app/verify-email?token=tok123&email=nuevo%40empresa.ec',
        'María Pérez',
      );

      expect(captured).toHaveLength(1);
      const { html, text } = captured[0];
      expect(html).toContain('https://cdn.zelys.app/brand/zelys-logo-email.png');
      expect(html).toContain('width="40"');
      expect(html).toContain('height="40"');
      expect(html).toContain('alt="Zelys"');
      expect(html).not.toMatch(/<svg[\s>]/i);
      expect(html).not.toContain('zelys-icon.svg');
      expect(text).toContain('https://acme.zelys.app/verify-email?token=tok123');
    } finally {
      sendSpy.mockRestore();
    }
  });

  it('verifies valid Standard Webhooks HMAC-SHA256 signatures via resend@6 webhooks.verify()', () => {
    const secret = `whsec_${Buffer.from('zelys-super-secret-webhook-key-2026').toString('base64')}`;
    const payload = JSON.stringify({
      type: 'email.delivered',
      created_at: new Date().toISOString(),
      data: {
        email_id: 're_123456',
        from: 'Zelys <no-reply@zelys.app>',
        to: ['cliente@empresa.ec'],
        subject: 'Factura Electrónica',
      },
    });
    const msgId = 'msg_test_001';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signStandardWebhook(payload, secret, msgId, timestamp);

    const verified = verifyResendWebhook({
      payload,
      headers: { id: msgId, timestamp, signature },
      webhookSecret: secret,
    });

    expect(verified.type).toBe('email.delivered');
    if (verified.type === 'email.delivered') {
      expect(verified.data.email_id).toBe('re_123456');
    }
  });

  it('rejects tampered payloads, invalid signatures, and stale timestamps', () => {
    const secret = `whsec_${Buffer.from('zelys-super-secret-webhook-key-2026').toString('base64')}`;
    const payload = JSON.stringify({ type: 'email.bounced', data: { email_id: 're_999' } });
    const msgId = 'msg_test_002';
    const nowTs = String(Math.floor(Date.now() / 1000));
    const validSig = signStandardWebhook(payload, secret, msgId, nowTs);

    // Tampered payload
    expect(() =>
      verifyResendWebhook({
        payload: JSON.stringify({ type: 'email.delivered', data: { email_id: 're_999' } }),
        headers: { id: msgId, timestamp: nowTs, signature: validSig },
        webhookSecret: secret,
      }),
    ).toThrow();

    // Bad signature
    expect(() =>
      verifyResendWebhook({
        payload,
        headers: { id: msgId, timestamp: nowTs, signature: 'v1,invalidSignatureBase64==' },
        webhookSecret: secret,
      }),
    ).toThrow();

    // Expired timestamp (10 minutes ago)
    const oldTs = String(Math.floor(Date.now() / 1000) - 600);
    const oldSig = signStandardWebhook(payload, secret, msgId, oldTs);
    expect(() =>
      verifyResendWebhook({
        payload,
        headers: { id: msgId, timestamp: oldTs, signature: oldSig },
        webhookSecret: secret,
      }),
    ).toThrow();
  });
});
