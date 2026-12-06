/*
 * 密钥路径解析：配置里的相对路径以仓库根为准；从别的机器带过来的绝对路径不能把部署打死，
 * 缺失时回退到本机默认路径，完全没有才报错。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSigningKeyFile, repositoryRoot, signingKeyFile } from '../../packages/api-server/src/local-paths.ts';

test('the deployment resolves its own key when configuration names another machine', () => {
  // 本机已有的默认私钥必须压过一条来自 Windows 的绝对路径。
  const resolved = signingKeyFile('D:\\my213\\closechat\\.local\\keys\\server-rsa.pem');
  assert.equal(resolved, defaultSigningKeyFile);
});

test('a relative path is resolved against the repository root', () => {
  assert.equal(signingKeyFile('.local/keys/server-rsa.pem'), join(repositoryRoot, '.local', 'keys', 'server-rsa.pem'));
});

test('an unavailable absolute path never becomes the deployment key', () => {
  // 指向不存在的绝对路径时不允许返回它自己，否则读文件会直接 ENOENT 把服务打死。
  const resolved = signingKeyFile('/nonexistent/other-machine/server-rsa.pem');
  assert.equal(resolved, defaultSigningKeyFile);
  assert.ok(resolved.endsWith('server-rsa.pem'));
});

