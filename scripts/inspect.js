#!/usr/bin/env node
import { GateSystem } from '../src/core/system.js';

const system = new GateSystem();
const report = system.runBatchInspection();

console.log('体育馆离线检票端 · 36份票务包三向实检');
console.log(`进程启动派生时间: ${system.bundle.generatedAt}`);
console.log(`签名算法: Ed25519；公钥指纹: ${system.bundle.keyFingerprint}`);
console.log(`作废清单版本: v${report.revocationVersion}；失效批次 ${report.revokedBatches.length} 个`);
for (const batch of report.revokedBatches) {
  console.log(`  - ${batch.batchId} | ${batch.reason} | ${batch.revokedAt}`);
}
console.log('');
console.log('序号 分类       分区 票号              批次                         实际结果码                 判定');
for (const row of report.rows) {
  const category = row.kind.padEnd(11, ' ');
  const zone = row.zoneId.padEnd(2, ' ');
  const ticketId = String(row.actual.ticketId ?? '-').padEnd(18, ' ');
  const batchId = String(row.batchId ?? '-').padEnd(28, ' ');
  const code = String(row.actual.code).padEnd(24, ' ');
  console.log(
    `${String(row.index).padStart(2, '0')}   ${category} ${zone} ${ticketId} ${batchId} ${code} ${row.matched ? 'PASS' : 'FAIL'}`,
  );
}
console.log('');
console.log(`批量核验耗时: ${report.elapsedMs.toFixed(2)} ms`);
console.log(`三向匹配: ${report.allMatched ? 'PASS（24正常 / 6篡改 / 6作废）' : 'FAIL'}`);

if (!report.allMatched) {
  const failed = report.rows.filter((row) => !row.matched);
  console.error('未按预期拦截/放行的样本:');
  for (const row of failed) {
    console.error(`- ${row.sampleId} expected=${row.expectedCode} actual=${row.actual.code}`);
  }
  process.exit(1);
}
