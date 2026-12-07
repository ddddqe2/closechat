/*
 * Redis-backed admission budgets for registration, profile lookup and admin login.
 * Counters are keyed by an HMAC of the source network and subject so Redis never holds
 * raw addresses or usernames, and a failed Redis call is reported to the caller to fail closed.
 */
import { createHmac } from 'node:crypto';
import { Redis } from 'ioredis';
import ipaddr from 'ipaddr.js';

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface Budget {
  global: number;
  source: number;
  pair: number;
}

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

const budgets = {
  registration: { global: 120, source: 12, pair: 5 },
  lookup: { global: 600, source: 60, pair: 20 },
  mediaUpload: { global: 120, source: 24, pair: 12 },
  mediaDownload: { global: 3000, source: 300, pair: 180 },
  mediaRelay: { global: 3000, source: 300, pair: 180 },
  adminLogin: { global: 60, source: 10, pair: 5 },
} as const;

export type AdmissionScope = keyof typeof budgets;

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

export class AdmissionLimiter {
  private readonly key: Buffer;

  private readonly prefix: string;

  private readonly redis: Pick<Redis, 'eval'>;

  constructor(redis: Pick<Redis, 'eval'>, secret: string, prefix: string) {
    this.redis = redis;
    this.key = Buffer.from(secret, 'base64url');
    if (this.key.byteLength !== 32 || this.key.toString('base64url') !== secret) {
      throw new Error('Admission secret must encode exactly 32 bytes in base64url');
    }
    if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(prefix)) throw new Error('Invalid Redis namespace');
    this.prefix = prefix;
  }

  registration(remoteAddress: string, inviteCode: string): Promise<RateLimitDecision> {
    return this.consume('registration', remoteAddress, inviteCode);
  }

  lookup(remoteAddress: string, username: string): Promise<RateLimitDecision> {
    return this.consume('lookup', remoteAddress, username);
  }

  mediaUpload(remoteAddress: string, accountId: string): Promise<RateLimitDecision> {
    return this.consume('mediaUpload', remoteAddress, accountId);
  }

  mediaDownload(remoteAddress: string, accountId: string, relay: boolean): Promise<RateLimitDecision> {
    return this.consume(relay ? 'mediaRelay' : 'mediaDownload', remoteAddress, accountId);
  }

  adminLogin(remoteAddress: string, username: string): Promise<RateLimitDecision> {
    return this.consume('adminLogin', remoteAddress, username);
  }

  /**
   * Renames allowed per account per rolling day. Pass consume=false to read the remaining
   * budget without spending it, which is what the settings screen needs.
   */
  async usernameChange(accountId: string, consume = true): Promise<{ allowed: boolean; remaining: number }> {
    const key = this.prefix + '{username}:' + this.digest('username', 'account', accountId);
    const script = [
      'local used = tonumber(redis.call("GET", KEYS[1]) or "0")',
      'if ARGV[2] == "1" then',
      '  if used >= tonumber(ARGV[3]) then return {used, 0} end',
      '  used = redis.call("INCR", KEYS[1])',
      '  if used == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end',
      'end',
      'return {used, 1}',
    ].join('\n');
    const reply = await this.redis.eval(script, 1, key, 24 * 60 * 60 * 1000, consume ? '1' : '0', '3');
    const used = Number((reply as number[])[0]);
    if (!Number.isSafeInteger(used)) throw new Error('Invalid Redis budget reply');
    return { allowed: used <= 3, remaining: Math.max(0, 3 - used) };
  }

  private async consume(scope: AdmissionScope, remoteAddress: string, subjectValue: string): Promise<RateLimitDecision> {
    const address = ipaddr.process(remoteAddress);
    const network = address.kind() === 'ipv6' ? address.toByteArray().slice(0, 8).join('.') : address.toString();
    const budget: Budget = budgets[scope];
    const namespace = this.prefix + '{' + scope + '}:';
    const source = this.digest(scope, 'source', network);
    const pair = this.digest(scope, 'pair', network, subjectValue);
    const reply = await this.redis.eval(consumeScript, 3, namespace + 'global', namespace + 'source:' + source,
      namespace + 'pair:' + pair, budget.global, budget.source, budget.pair, 60_000);
    if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0 || reply > 60_000) {
      throw new Error('Invalid Redis admission result');
    }
    return reply === 0 ? { allowed: true } : { allowed: false, retryAfterSeconds: Math.ceil(reply / 1000) };
  }

  private digest(...fields: string[]): string {
    return createHmac('sha256', this.key).update(JSON.stringify(fields)).digest('hex');
  }
}
