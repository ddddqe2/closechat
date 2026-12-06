/*
 * Browser TOTP used only during first-run enrolment: the operator confirms possession
 * by entering a code computed from the secret generated in this tab. The server verifies
 * the same value with its own implementation before sealing the secret.
 */
import { insecureOriginMessage, secureCryptoAvailable } from '../platform-crypto.ts';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

function decodeBase32(text: string): Uint8Array {
  const normalized = text.replace(/[=\s]/g, '').toUpperCase();
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of normalized) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('invalid_base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(bytes);
}

export function generateSecret(): string {
  if (!secureCryptoAvailable()) throw new Error(insecureOriginMessage);
  return encodeBase32(crypto.getRandomValues(new Uint8Array(20)));
}

export function stepAt(now = Date.now()): number {
  return Math.floor(now / 1000 / 30);
}

export async function totpCode(secret: string, now = Date.now()): Promise<string> {
  if (!secureCryptoAvailable()) throw new Error(insecureOriginMessage);
  const key = decodeBase32(secret);
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(stepAt(now)));
  const cryptoKey = await crypto.subtle.importKey('raw', key as unknown as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, counter));
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % 1_000_000).padStart(6, '0');
}

export function formatSecret(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function otpauthUri(secret: string, account: string, issuer = 'CloseChat'): string {
  const query = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return 'otpauth://totp/' + encodeURIComponent(issuer + ':' + account) + '?' + query.toString();
}
/** Turns a rejected code into a diagnosis: wrong digits, or clocks two minutes apart. */
export function totpFailureMessage(error: unknown): string {
  const candidate = error as { message?: unknown; data?: unknown } | null;
  const data = (candidate?.data ?? null) as { skew_seconds?: number; server_time?: number } | null;
  const skew = typeof data?.skew_seconds === 'number' ? Math.abs(data.skew_seconds) : 0;
  if (skew > 0) {
    return '验证码本身有效，但与服务器时钟相差约 ' + skew + ' 秒。TOTP 只容忍 ±30 秒，请先校准服务器与验证器所在设备的时间。';
  }
  const serverTime = typeof data?.server_time === 'number' ? new Date(data.server_time) : null;
  const tail = serverTime ? '（服务器时间 ' + serverTime.toLocaleTimeString('zh-CN', { hour12: false }) + '，验证器设备需与它相差不超过 30 秒）' : '';
  return (typeof candidate?.message === 'string' ? candidate.message : '验证码校验失败') + tail;
}
