/*
 * 组装可部署包并归档。产物是「源码 + 已构建前端 + 工作区清单 + 三平台启动入口」，服务器上首次启动会
 * 安装生产依赖；原生依赖（argon2、sharp）必须按目标平台装，所以归档按平台分开，Windows 用 zip、
 * 类 Unix 用 tar.gz。
 *
 *   pnpm run package                 # 当前平台
 *   pnpm run package -- --platform linux|macos|windows
 *   pnpm run package -- --skip-build # 复用已构建的前端产物
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const platform = option('--platform', process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux');
if (!['linux', 'macos', 'windows'].includes(platform)) throw new Error('未知平台：' + platform);

const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const name = 'closechat-' + version + '-' + platform;
const releaseRoot = join(root, 'release', name);
const archiveBase = join(root, 'release', 'closechat-' + version + '-' + platform);
const archive = archiveBase + (platform === 'windows' ? '.zip' : '.tar.gz');

const viteBin = join(root, 'packages', 'frontend', 'node_modules', 'vite', 'bin', 'vite.js');
if (!flag('--skip-build')) {
  console.log('[package] 构建前端');
  for (const configArgs of [['build'], ['build', '--config', 'vite.admin.config.ts']]) {
    const result = spawnSync(process.execPath, [viteBin, ...configArgs], { cwd: join(root, 'packages', 'frontend'), stdio: 'inherit' });
    if (result.status !== 0) throw new Error('前端构建失败：' + configArgs.join(' '));
  }
} else if (!existsSync(join(root, 'packages', 'frontend', 'dist', 'index.html'))) {
  throw new Error('缺少前端产物：先不带 --skip-build 运行一次');
}

console.log('[package] 组装 ' + name);
rmSync(releaseRoot, { recursive: true, force: true });
mkdirSync(releaseRoot, { recursive: true });

const copy = (from, to) => {
  const source = join(root, from);
  if (!existsSync(source)) throw new Error('缺少必需文件：' + from);
  cpSync(source, join(releaseRoot, to), { recursive: true });
};

for (const file of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', 'tsconfig.base.json', '.env.example']) {
  copy(file, file);
}
for (const dir of ['packages/shared', 'packages/ws-server', 'packages/api-server']) {
  copy(dir + '/package.json', dir + '/package.json');
  copy(dir + '/tsconfig.json', dir + '/tsconfig.json');
  copy(dir + '/src', dir + '/src');
}
copy('packages/frontend/package.json', 'packages/frontend/package.json');
copy('packages/frontend/index.html', 'packages/frontend/index.html');
copy('packages/frontend/admin.html', 'packages/frontend/admin.html');
copy('packages/frontend/dist', 'packages/frontend/dist');
copy('packages/frontend/dist-admin', 'packages/frontend/dist-admin');
copy('scripts/init-secrets.mjs', 'scripts/init-secrets.mjs');
copy('scripts/provision-databases.sql', 'scripts/provision-databases.sql');

const common = [
  'set -e',
  'cd "$(dirname "$0")"',
  'if ! command -v node >/dev/null 2>&1; then echo "需要 Node.js 22.18 或更新版本"; exit 1; fi',
  'if [ ! -d node_modules ]; then',
  '  if command -v pnpm >/dev/null 2>&1; then pnpm install --prod --frozen-lockfile; else npx -y pnpm@10 install --prod --frozen-lockfile; fi',
  'fi',
  'exec node packages/api-server/src/server.ts',
].join('\n');

writeFileSync(join(releaseRoot, 'start.sh'), common + '\n', { mode: 0o755 });
writeFileSync(join(releaseRoot, 'start.command'), common + '\n', { mode: 0o755 });
writeFileSync(join(releaseRoot, 'admin.sh'), common.replace('src/server.ts', 'src/admin/admin-server.ts') + '\n', { mode: 0o755 });

const windows = [
  '@echo off',
  'setlocal',
  'cd /d "%~dp0"',
  'where node >nul 2>nul || (echo 需要 Node.js 22.18 或更新版本 & exit /b 1)',
  'if not exist node_modules (',
  '  where pnpm >nul 2>nul && (call pnpm install --prod --frozen-lockfile) || (call npx -y pnpm@10 install --prod --frozen-lockfile)',
  ')',
  'node packages\\api-server\\src\\server.ts',
].join('\r\n');
writeFileSync(join(releaseRoot, 'start.cmd'), windows + '\r\n');
writeFileSync(join(releaseRoot, 'admin.cmd'), windows.replace('src\\server.ts', 'src\\admin\\admin-server.ts') + '\r\n');

writeFileSync(join(releaseRoot, 'README.txt'), [
  'CloseChat ' + version,
  '',
  '1. 复制 .env.example 为 .env，填 MySQL、Redis 与密钥（首次可运行 node scripts/init-secrets.mjs）。',
  '2. 启动聊天：start.sh（Linux）/ start.command（macOS）/ start.cmd（Windows）。',
  '3. 启动管理端：admin.sh / admin.cmd，独立端口。',
  '4. 首次启动会安装生产依赖；原生依赖按当前平台编译，换平台请用对应归档。',
  '',
].join('\n'));

// 入口在打包前就核对：归档格式各不相同，用 tar 去读 zip 只会得到假错误。
for (const entry of ['start.sh', 'start.command', 'start.cmd', 'admin.sh', 'admin.cmd']) {
  if (!existsSync(join(releaseRoot, entry))) throw new Error('缺少启动入口：' + entry);
}

console.log('[package] 归档 ' + archive);
rmSync(archive, { force: true });
// 归档根就是部署根：解压即得到 start.sh、packages/ 等，不再多套一层以版本命名的目录，
// 也不用 ./ 前缀，任何解压工具展开都得到同样的相对路径。
const entries = readdirSync(releaseRoot);
if (platform === 'windows') {
  // Windows 自带 bsdtar 可直接产出 zip（-a 按扩展名推断格式）。
  execFileSync('tar', ['-a', '-c', '-f', archive, '-C', releaseRoot, ...entries], { stdio: 'inherit' });
} else {
  execFileSync('tar', ['-czf', archive, '-C', releaseRoot, ...entries], { stdio: 'inherit' });
}
console.log('[package] 完成：' + archive);
