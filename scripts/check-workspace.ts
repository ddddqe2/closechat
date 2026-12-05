/*
 * Checks the repository layout and the configuration contract without connecting
 * to services. Only the explicitly requested local check reads private values.
 */
import { statSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = ['frontend', 'api-server', 'ws-server', 'shared'];
const portGroups = [
  ['DEV_FRONTEND_PORT', 'DEV_API_PORT', 'DEV_WS_PORT', 'DEV_ADMIN_PORT'],
  ['API_PORT', 'WS_PORT', 'ADMIN_PORT'],
];
const paths = ['API_PATH', 'WS_PATH', 'ADMIN_PATH'];
const prefix = 'CLOSECHAT_';

export function validateEnvironment(env: Record<string, string>, local = false): string[] {
  const errors: string[] = [];
  const read = (key: string) => env[prefix + key] ?? '';
  const scopes = ['API', 'WS', 'ADMIN'];
  const validPort = (value: string) => /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535;
  if (env.NODE_ENV !== 'development') errors.push('Expected NODE_ENV=development for the baseline check');
  if (!['127.0.0.1', '::1'].includes(read('HOST'))) errors.push('Development bind host must be loopback');
  for (const group of portGroups) {
    const ports = group.map(read);
    if (ports.some((port) => !validPort(port))) errors.push('Invalid listener port in ' + group.join(', '));
    if (new Set(ports).size !== ports.length) errors.push('Listener ports collide in ' + group.join(', '));
  }
  for (const path of paths) {
    if (!/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(read(path))) errors.push('Invalid path: ' + path);
  }
  for (let i = 0; i < scopes.length; i++) {
    for (let j = i + 1; j < scopes.length; j++) {
      const a = read(scopes[i] + '_PATH');
      const b = read(scopes[j] + '_PATH');
      if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) errors.push('Listener paths overlap');
    }
  }
  const origin = (key: string): string | undefined => {
    try {
      const url = new URL(read(key));
      if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
    } catch { /* Report only the key, since the URL might include credentials. */ }
    errors.push('Expected an HTTPS origin in ' + key);
  };
  const publicOrigin = origin('PUBLIC_URL');
  const adminOrigin = origin('ADMIN_URL');
  if (publicOrigin && publicOrigin === adminOrigin) errors.push('Public and administration origins must differ');
  if (!read('DB_MYSQL_HOST') || !validPort(read('DB_MYSQL_PORT')) || !read('DB_MYSQL_USER')) errors.push('Invalid MySQL endpoint or identity');
  if (read('DB_MYSQL_DATABASE') !== 'qzx_croom') errors.push('Development database must be qzx_croom');
  if (local ? !read('DB_MYSQL_PASSWORD').trim() : read('DB_MYSQL_PASSWORD') !== '') errors.push(local ? 'MySQL password is missing' : 'The example must not contain a MySQL password');
  try {
    const redis = new URL(read('REDIS_URL'));
    if (!['redis:', 'rediss:'].includes(redis.protocol) || !redis.hostname) throw new Error();
    if (!local && (redis.username || redis.password)) errors.push('The example must not contain Redis credentials');
  } catch { errors.push('Invalid Redis URL'); }
  if (!/^closechat:[a-zA-Z0-9:_-]*$/.test(read('REDIS_PREFIX'))) errors.push('Invalid Redis namespace');
  if (!local) for (const key of ['KEY_DIR', 'ADMIN_SECRET_FILE', 'AUDIT_DSN', 'JWT_SIGNING_KEY_FILE', 'RSA_KEY_FILE']) {
    if (!(prefix + key in env) || read(key) !== '') errors.push('Expected a blank template entry: ' + key);
  }
  return errors;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--local')) throw new Error('Unknown workspace check arguments');
  const local = args[0] === '--local';
  const fromRoot = (file: string) => resolve(root, file);
  for (const dir of ['docs', '_audit', 'dev', 'scripts', 'tests', ...packages.map((name) => 'packages/' + name + '/src')]) {
    if (!statSync(fromRoot(dir)).isDirectory()) throw new Error('Missing directory: ' + dir);
  }
  for (const name of packages) {
    const data = JSON.parse(readFileSync(fromRoot('packages/' + name + '/package.json'), 'utf8'));
    if (data.name !== '@closechat/' + name || data.private !== true || data.type !== 'module') throw new Error('Invalid package identity: ' + name);
  }
  const ignore = new Set(readFileSync(fromRoot('.gitignore'), 'utf8').split(/\r?\n/));
  for (const line of ['.env', '.env.*', '!.env.example']) if (!ignore.has(line)) throw new Error('Missing ignore rule: ' + line);
  const env = parseEnv(readFileSync(fromRoot(local ? '.env' : '.env.example'), 'utf8'));
  const errors = validateEnvironment(env, local);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(local ? 'CloseChat local development configuration is valid (no network checks).' : 'CloseChat workspace baseline is valid.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); } catch (error) {
    console.error(error instanceof Error ? error.message : 'Workspace check failed');
    process.exitCode = 1;
  }
}
