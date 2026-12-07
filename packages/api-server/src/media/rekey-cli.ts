/* Explicit maintenance command for legacy deployment-key images. */
import { resolveEnvironment } from '../config.ts';
import { mysqlPool, resolveDatabaseTargets } from '../database.ts';
import { MySqlChatStore } from '../mysql-store.ts';
import { AdmissionLimiter, createAdmissionRedis } from '../rate-limit.ts';
import { ChatImages } from './images.ts';
import { createMediaStorage } from './storage.ts';

async function main() {
  const args = process.argv.slice(2);
  const selected = args.find(arg => arg.startsWith('--media='))?.slice('--media='.length);
  const apply = args.includes('--apply');
  if (args.length !== Number(apply) + Number(selected !== undefined) ||
      (selected !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(selected))) {
    throw new Error('用法：node packages/api-server/src/media/rekey-cli.ts [--media=<UUID>] [--apply]');
  }
  const env = resolveEnvironment();
  const required = (name: string) => {
    if (!env[name]) throw new Error('缺少 ' + name);
    return env[name];
  };
  const [businessTarget, keyTarget] = resolveDatabaseTargets(env, false, ['business', 'keys']);
  const business = mysqlPool(businessTarget!, 1);
  try {
    const [rows] = await business.execute(
      "SELECT BIN_TO_UUID(media_id) AS id FROM media_objects WHERE message_seq IS NOT NULL AND JSON_CONTAINS_PATH(descriptor, 'one', '$.key') = 0" +
      (selected ? ' AND media_id = UUID_TO_BIN(?)' : '') + ' ORDER BY media_id', selected ? [selected] : []);
    const items = rows as Array<{ id: string }>;
    console.log('[media:rekey] legacy=' + items.length);
    if (!apply || !items.length) return;
    const keys = mysqlPool(keyTarget!, 1);
    const redis = createAdmissionRedis(required('CLOSECHAT_REDIS_URL'));
    const storage = createMediaStorage(env);
    try {
      const messageKey = required('CLOSECHAT_MESSAGE_KEY');
      const chat = new MySqlChatStore(business, keys, messageKey, required('CLOSECHAT_KEK_KEY'));
      const images = new ChatImages(business, chat, storage,
        new AdmissionLimiter(redis, required('CLOSECHAT_RATE_LIMIT_HMAC_KEY'), required('CLOSECHAT_REDIS_PREFIX')), messageKey);
      let failed = 0;
      for (const { id } of items) {
        try { await images.rekeyLegacy(id); }
        catch { failed++; console.error('[media:rekey] failed media=' + id); }
      }
      console.log('[media:rekey] failed=' + failed);
      if (failed) process.exitCode = 1;
    } finally { redis.disconnect(); await Promise.all([storage.close(), keys.end()]); }
  } finally { await business.end(); }
}
void main().catch(error => { console.error('[media:rekey]', error instanceof Error ? error.message : 'failed'); process.exitCode = 1; });
