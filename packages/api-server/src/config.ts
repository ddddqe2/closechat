/*
 * Loads the workspace .env and the machine-local secrets without depending on the
 * process working directory or on CLI flags. Existing process values always win, and an
 * empty placeholder in .env never shadows a real value from secrets.env.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { reconcileEnvFile } from './env-reconcile.ts';
import { log } from './log.ts';

export const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export function resolveEnvironment(root = workspaceRoot, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const file of [resolve(root, '.env'), resolve(root, '.local/secrets.env')]) {
    if (!existsSync(file)) continue;
    for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
      if (!env[key]) env[key] = value;
    }
  }
  return env;
}

export function loadEnvironment(): void {
  Object.assign(process.env, resolveEnvironment());
  // New versions may add keys to .env.example. Append only what the local file has never
  // seen; the values take effect on the next start.
  const reconciled = reconcileEnvFile(workspaceRoot);
  if (reconciled.added.length) {
    log('env', '.env → 补齐缺失项', { count: reconciled.added.length, keys: reconciled.added.join(',') });
  }
}
