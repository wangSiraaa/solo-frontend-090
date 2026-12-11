import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve, relative, extname } from 'node:path';

const root = resolve('.');
const textExtensions = new Set(['.js', '.mjs', '.cjs', '.json', '.html', '.css', '.md', '.sh']);
const skippedDirectories = new Set(['.git', 'node_modules', 'coverage', '.nyc_output', 'runtime', 'data']);

async function walk(directory) {
  const entries = [];
  const items = await readdir(directory, { withFileTypes: true });
  for (const item of items) {
    if (item.isDirectory() && skippedDirectories.has(item.name)) continue;
    const absolute = resolve(directory, item.name);
    if (item.isDirectory()) {
      entries.push(...await walk(absolute));
    } else if (textExtensions.has(extname(item.name))) {
      entries.push(absolute);
    }
  }
  return entries;
}

test('代码仓与公开静态包中没有私钥材料、PEM密钥文件或运行时缓存', async () => {
  const files = await walk(root);
  const privateKeyPattern = /-----BEGIN (?:RSA |EC |ED25519 |OPENSSH |PGP )?PRIVATE KEY-----/;
  const offenders = [];

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    if (privateKeyPattern.test(content)) {
      offenders.push(relative(root, file));
    }
  }
  assert.deepEqual(offenders, [], `发现私钥材料: ${offenders.join(', ')}`);

  const forbiddenArtifacts = ['runtime', 'data', 'keys', 'secrets'];
  for (const name of forbiddenArtifacts) {
    const info = await stat(resolve(root, name)).catch(() => null);
    assert.equal(info, null, `不应提交运行时/密钥目录: ${name}`);
  }

  const pemFiles = [];
  async function findPem(directory) {
    const items = await readdir(directory, { withFileTypes: true });
    for (const item of items) {
      if (item.isDirectory() && skippedDirectories.has(item.name)) continue;
      const absolute = resolve(directory, item.name);
      if (item.isDirectory()) await findPem(absolute);
      if (/\.(pem|key|p12|pfx)$/i.test(item.name)) pemFiles.push(relative(root, absolute));
    }
  }
  await findPem(root);
  assert.deepEqual(pemFiles, []);

  const gitignore = await readFile(resolve(root, '.gitignore'), 'utf8');
  assert.match(gitignore, /node_modules\//);
  assert.match(gitignore, /runtime\//);
  assert.match(gitignore, /\*\.pem/);
});
