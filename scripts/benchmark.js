#!/usr/bin/env node
import { performance } from 'node:perf_hooks';
import { deriveOfflineBundle } from '../src/core/tickets.js';
import { verifyBatch } from '../src/core/verify.js';

const LIMIT_MS = 200;
const LIMIT_HEAP_BYTES = 10 * 1024 * 1024;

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

const expected = {
  OK: 24,
  E_SIGNATURE_INVALID: 6,
  E_REVOKED_BATCH: 6,
};
const countsOk = Object.entries(expected).every(([code, count]) => report.summary[code] === count);
const timeOk = elapsedMs < LIMIT_MS;
const memoryOk = heapDelta < LIMIT_HEAP_BYTES;

console.log('36份票包批量核验性能基线');
console.log(`- 核验数量: ${report.total}`);
console.log(`- 耗时: ${elapsedMs.toFixed(2)} ms（红线 < ${LIMIT_MS} ms）`);
console.log(`- 堆增量: ${(heapDelta / 1024 / 1024).toFixed(3)} MiB（红线 < 10 MiB）`);
console.log(`- 结果分布: ${JSON.stringify(report.summary)}`);
console.log(`- 分类计数: ${countsOk ? 'PASS' : 'FAIL'}`);
console.log(`- 耗时红线: ${timeOk ? 'PASS' : 'FAIL'}`);
console.log(`- 堆内存红线: ${memoryOk ? 'PASS' : 'FAIL'}`);

if (!countsOk || !timeOk || !memoryOk) {
  process.exit(1);
}
