import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { deriveOfflineBundle } from '../src/core/tickets.js';
import { verifyBatch } from '../src/core/verify.js';

const BATCH_LIMIT_MS = 200;
const HEAP_LIMIT_BYTES = 10 * 1024 * 1024;

test('36份批量核验低于200ms且批验后堆增低于10MiB', () => {
  const bundle = deriveOfflineBundle();

  if (typeof global.gc === 'function') global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const report = verifyBatch(bundle.packages, {
    publicKey: bundle.publicKey,
    revocationList: bundle.revocation,
  });
  const elapsedMs = performance.now() - started;
  if (typeof global.gc === 'function') global.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  const heapDelta = Math.max(0, heapAfter - heapBefore);

  assert.equal(report.total, 36);
  assert.equal(report.summary.OK, 24);
  assert.equal(report.summary.E_SIGNATURE_INVALID, 6);
  assert.equal(report.summary.E_REVOKED_BATCH, 6);
  assert.ok(elapsedMs < BATCH_LIMIT_MS, `batch took ${elapsedMs.toFixed(2)}ms`);
  assert.ok(heapDelta < HEAP_LIMIT_BYTES, `heap grew ${(heapDelta / 1024 / 1024).toFixed(2)}MiB`);

  console.log(`[performance] elapsed=${elapsedMs.toFixed(2)}ms heapDelta=${(heapDelta / 1024 / 1024).toFixed(3)}MiB`);
});

test('npm run bench 脚本独立实测并满足同样红线', () => {
  const output = execFileSync(process.execPath, ['--expose-gc', resolve('scripts/benchmark.js')], {
    cwd: resolve('.'),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.match(output, /三向?|结果分布/);
  assert.match(output, /耗时红线: PASS/);
  assert.match(output, /堆内存红线: PASS/);
  assert.match(output, /分类计数: PASS/);
});
