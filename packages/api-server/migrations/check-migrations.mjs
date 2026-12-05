import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const identity = readFileSync(new URL('./001-identity.sql', import.meta.url), 'utf8');
const audit = readFileSync(new URL('./002-audit-store.sql', import.meta.url), 'utf8');
const normalized = (sql) => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

for (const [name, sql] of [['identity', identity], ['audit', audit]]) {
  const source = normalized(sql);
  assert.doesNotMatch(source, /\b(DROP|TRUNCATE|ALTER|RENAME)\b/i, name + ' migration may not destroy or mutate an existing schema');
  assert.doesNotMatch(source, /\bCREATE\s+DATABASE\b/i, name + ' migration may not select or create an environment database');
  assert.match(source, /ENGINE\s*=\s*InnoDB\s*;$/i, name + ' tables must use InnoDB');
}
assert.match(identity, /UNIQUE KEY accounts_username_unique \(username\)/);
assert.match(identity, /password_hash VARCHAR\(255\)/);
assert.match(identity, /CREATE TABLE IF NOT EXISTS account_credentials/);
assert.doesNotMatch(identity, /CREATE TABLE IF NOT EXISTS (?:messages|message_keys|device_auth_keys)/);
assert.match(audit, /CREATE TABLE IF NOT EXISTS admin_audit_events/);
assert.doesNotMatch(audit, /message_body|private_key|auth_key|ciphertext|payload/i);
console.log('Identity migration constraints passed; no SQL was executed.');
