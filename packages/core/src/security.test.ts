import { describe, expect, it } from 'vitest';
import { escapeHtml } from './notifications/templates.ts';
import { constantTimeEqual, hashRequest, maskEmail, orderAccessToken, verifyOrderAccessToken } from './security.ts';

const SECRET = 'unit-test-secret-0123456789abcdef0123';

describe('order access tokens', () => {
  it('verifies a token only for the order it was issued for', () => {
    const token = orderAccessToken(SECRET, 'order-a');
    expect(verifyOrderAccessToken(SECRET, 'order-a', token)).toBe(true);
    expect(verifyOrderAccessToken(SECRET, 'order-b', token)).toBe(false);
  });

  it('rejects missing, truncated and other-secret tokens', () => {
    const token = orderAccessToken(SECRET, 'order-a');
    expect(verifyOrderAccessToken(SECRET, 'order-a', undefined)).toBe(false);
    expect(verifyOrderAccessToken(SECRET, 'order-a', token.slice(0, -1))).toBe(false);
    expect(verifyOrderAccessToken('another-secret-0123456789abcdef0123', 'order-a', token)).toBe(false);
  });

  it('has at least 256 bits of entropy (43 base64url chars)', () => {
    expect(orderAccessToken(SECRET, 'x')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('helpers', () => {
  it('constantTimeEqual handles different lengths', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
  });

  it('hashRequest is independent of key order and ignores undefined', () => {
    expect(hashRequest({ a: 1, b: [1, 2], c: undefined })).toBe(hashRequest({ b: [1, 2], a: 1 }));
    expect(hashRequest({ a: 1 })).not.toBe(hashRequest({ a: 2 }));
  });

  it('masks emails for logs', () => {
    expect(maskEmail('alice@example.com')).toBe('a***@example.com');
  });

  it('escapes HTML in email templates', () => {
    expect(escapeHtml(`<img src=x onerror="alert('x')">&`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;',
    );
  });
});
