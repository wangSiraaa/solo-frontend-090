import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveOfflineBundle } from '../src/core/tickets.js';
import { verifyTicketPackage, verifyBatch } from '../src/core/verify.js';
import { GateSystem } from '../src/core/system.js';

test('进程起盘动态派生恰好36份票包且分类计数为24/6/6', () => {
  const bundle = deriveOfflineBundle({ now: new Date('2026-12-11T10:00:00Z') });
  assert.equal(bundle.samples.length, 36);
  assert.equal(bundle.packages.length, 36);
  assert.deepEqual(bundle.counts, {
    zones: 6,
    validPerZone: 4,
    tamperedPerZone: 1,
    revokedPerZone: 1,
    total: 36,
    valid: 24,
    tampered: 6,
    revoked: 6,
  });
  assert.equal(new Set(bundle.samples.map((sample) => sample.id)).size, 36);
  assert.match(bundle.keyPair.privateKey, /BEGIN PRIVATE KEY/);
  assert.match(bundle.keyPair.publicKey, /BEGIN PUBLIC KEY/);
  assert.equal(bundle.revocation.batches.length, 6);
});

test('36份票包三向实检：正常通过、单字节篡改与作废批次全部精准归类', () => {
  const system = new GateSystem();
  const report = system.runBatchInspection();

  assert.equal(report.total, 36);
  assert.equal(report.allMatched, true, report.rows.filter((row) => !row.matched).map((r) => `${r.sampleId}:${r.expectedCode}->${r.actual.code}`).join('\n'));
  assert.deepEqual(report.summary, { OK: 24, E_SIGNATURE_INVALID: 6, E_REVOKED_BATCH: 6 });

  for (const row of report.rows) {
    const result = row.actual;
    if (row.kind === 'valid') {
      assert.equal(result.valid, true, `${row.sampleId} should pass`);
      assert.equal(result.code, 'OK');
    } else if (row.kind === 'tampered') {
      assert.equal(result.valid, false);
      assert.equal(result.code, 'E_SIGNATURE_INVALID');
    } else if (row.kind === 'revoked') {
      assert.equal(result.valid, false);
      assert.equal(result.code, 'E_REVOKED_BATCH');
      assert.equal(result.revokedBatch.batchId, row.batchId);
    }
  }

  const tamperedRows = report.rows.filter((row) => row.kind === 'tampered');
  assert.ok(tamperedRows.every((row) => row.mutation?.changedBytes === 1));
  assert.ok(tamperedRows.every((row) => row.mutation?.offset >= 0));

  const revokedIds = report.revokedBatches.map((batch) => batch.batchId).sort();
  assert.deepEqual(revokedIds, [
    'BATCH-A-VOID-20261211',
    'BATCH-B-VOID-20261211',
    'BATCH-C-VOID-20261211',
    'BATCH-D-VOID-20261211',
    'BATCH-E-VOID-20261211',
    'BATCH-F-VOID-20261211',
  ]);
});

test('六个分区的相邻正常票均可即时验签通过', () => {
  const bundle = deriveOfflineBundle();
  for (const zoneId of ['A', 'B', 'C', 'D', 'E', 'F']) {
    const valid = bundle.samples.find((sample) => sample.kind === 'valid' && sample.zoneId === zoneId);
    const result = verifyTicketPackage(valid.package, {
      publicKey: bundle.publicKey,
      revocationList: bundle.revocation,
    });
    assert.equal(result.valid, true, `${zoneId}: ${result.code} ${result.operatorMessage}`);
    assert.equal(result.zoneId, zoneId);
  }

  const b = bundle.samples.find((sample) => sample.kind === 'valid' && sample.zoneId === 'B');
  const a = bundle.samples.find((sample) => sample.kind === 'valid' && sample.zoneId === 'A');
  assert.ok(bundle.zones.find((zone) => zone.id === 'A').adjacent.includes('B'));
  assert.ok(bundle.zones.find((zone) => zone.id === 'B').adjacent.includes('A'));
  assert.equal(verifyTicketPackage(a.package, options(bundle)).code, 'OK');
  assert.equal(verifyTicketPackage(b.package, options(bundle)).code, 'OK');
});

test('畸形票包、错误签名与作废清单伪造均返回规范拒绝码且不抛堆栈', () => {
  const bundle = deriveOfflineBundle();
  assert.equal(verifyTicketPackage(null, options(bundle)).code, 'E_PACKAGE_MALFORMED');
  assert.equal(verifyTicketPackage({ format: 'wrong' }, options(bundle)).code, 'E_PACKAGE_MALFORMED');

  const valid = bundle.samples[0].package;
  const badSignature = { ...valid, signature: valid.signature.slice(0, -2) + (valid.signature.at(-2) === 'A' ? 'B' : 'A') };
  assert.equal(verifyTicketPackage(badSignature, options(bundle)).code, 'E_SIGNATURE_INVALID');

  const forgedRevocation = { ...bundle.revocation, version: 99, signature: 'bad-signature' };
  assert.equal(verifyTicketPackage(valid, {
    publicKey: bundle.publicKey,
    revocationList: forgedRevocation,
  }).code, 'E_REVOCATION_LIST_INVALID');
});

test('批量核验结果对象不包含私钥或本地源码路径', () => {
  const system = new GateSystem();
  const report = system.runBatchInspection();
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /BEGIN [A-Z ]*PRIVATE KEY/);
  assert.doesNotMatch(serialized, /\/workspace\/src/);
  assert.doesNotMatch(serialized, /\bat\s+[A-Za-z]+\s+\(/);
  const meta = JSON.stringify(system.getPublicMeta());
  assert.doesNotMatch(meta, /PRIVATE KEY/);
  assert.doesNotMatch(meta, /\/workspace/);
});

function options(bundle) {
  return { publicKey: bundle.publicKey, revocationList: bundle.revocation };
}
