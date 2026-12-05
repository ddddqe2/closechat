/*
 * Reserves registration attempts against shared Redis budgets. Client addresses
 * and invitation codes only contribute to keyed digests, never to stored values.
 */
import { createHmac } from 'node:crypto';
import { Redis } from 'ioredis';
import ipaddr from 'ipaddr.js';

const consumeScript = [
  'local retry = 0',
  'for i, key in ipairs(KEYS) do',
  '  local count = tonumber(redis.call("GET", key) or "0")',
  '  local ttl = redis.call("PTTL", key)',
  '  if ttl == -1 then return redis.error_reply("missing budget expiry") end',
  '  if count >= tonumber(ARGV[i]) then retry = math.max(retry, ttl, 1) end',
  'end',
  'if retry > 0 then return retry end',
  'for _, key in ipairs(KEYS) do',
  '  if redis.call("INCR", key) == 1 then redis.call("PEXPIRE", key, ARGV[4]) end',
  'end',
  'return 0',
].join('\n');

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export function createAdmissionRedis(url: string): Redis {
  if (!['redis:', 'rediss:'].includes(new URL(url).protocol)) throw new Error('Invalid Redis scheme');
  return new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 2000,
    commandTimeout: 1000,
  });
}

export class RegistrationRateLimiter {
  private readonly key: Buffer;
  private readonly scope: string;

  constructor(private readonly redis: Pick<Redis, 'eval'>, secret: string, prefix: string) {
    this.key = Buffer.from(secret, 'base64url');
    if (this.key.byteLength !== 32 || this.key.toString('base64url') !== secret) {
      throw new Error('Registration rate-limit secret must encode exactly 32 bytes in base64url');
    }
    if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(prefix)) throw new Error('Invalid Redis namespace');
    this.scope = prefix + '{auth.register}:';
  }

  async consume(remoteAddress: string, inviteCode: string): Promise<RateLimitDecision> {
    const address = ipaddr.process(remoteAddress);
    const network = address.kind() === 'ipv6' ? address.toByteArray().slice(0, 8).join('.') : address.toString();
    const source = this.digest('source', network);
    const pair = this.digest('pair', network, inviteCode);
    const reply = await this.redis.eval(consumeScript, 3, this.scope + 'global', this.scope + 'source:' + source,
      this.scope + 'pair:' + pair, 120, 12, 5, 60_000);
    if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0 || reply > 60_000) {
      throw new Error('Invalid Redis admission result');
    }
    return reply === 0 ? { allowed: true } : { allowed: false, retryAfterSeconds: Math.ceil(reply / 1000) };
  }

  private digest(...fields: string[]): string {
    return createHmac('sha256', this.key).update(JSON.stringify(fields)).digest('hex');
  }
}
