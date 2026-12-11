import test from 'node:test';
import assert from 'node:assert/strict';
import { GateSystem } from '../src/core/system.js';

function findSample(system, kind, zoneId, index = 0) {
  return system.bundle.samples
    .filter((sample) => sample.kind === kind && sample.zoneId === zoneId)[index];
}

test('入场放行台四项测试：票包更新、旧态滞后、停检锁、满员挡回，且历史流水一字不动', async (t) => {
  const system = new GateSystem({
    deskOptions: {
      // E区初始已有1人、上限2人，便于用真实E区票包走到“触顶”。
      capacities: { E: 2 },
      initialOccupancy: { E: 1 },
    },
  });
  const desk = system.desk;

  const baselineB = findSample(system, 'valid', 'B', 0).package;
  const baseline = system.admitPackage(baselineB);
  assert.equal(baseline.admission.admitted, true);
  assert.equal(baseline.admission.entry.seq, 1);
  const historyAfterBaseline = desk.ledger.snapshot();
  const baselineJson = JSON.stringify(historyAfterBaseline[0]);

  let snapshotAfterUpdate = null;

  await t.test('测试1：单个入口随票包改版记录新流水，revision 递增', () => {
    const ticketId = 'T-A-V01';
    const update = system.updateTicketPackageRevision(ticketId);
    assert.equal(update.previousRevision, 1);
    assert.equal(update.revision, 2);

    const response = system.admitPackage(update.package);
    assert.equal(response.verification.valid, true, response.verification.code);
    assert.equal(response.admission.admitted, true);
    assert.equal(response.admission.entry.seq, 2);
    assert.equal(response.admission.entry.ticketId, ticketId);
    assert.equal(response.admission.entry.packageRevision, 2);
    assert.equal(response.admission.entry.batchId, 'BATCH-A-MAIN-20261211');

    snapshotAfterUpdate = desk.ledger.snapshot();
    assert.equal(JSON.stringify(snapshotAfterUpdate[0]), baselineJson);
  });

  await t.test('测试2：消费旧核验态滞后时按最新作废清单重验并拒入', () => {
    const cSample = findSample(system, 'valid', 'C', 0);
    const stalePackage = cSample.package;
    const oldAttestation = system.createAttestation(stalePackage);

    assert.equal(oldAttestation.validAtCreation, true);
    assert.equal(oldAttestation.codeAtCreation, 'OK');
    assert.equal(oldAttestation.revocationVersion, 1);

    // 主办方在旧凭证生成后作废 C 区主批次，清单版本推进到 v2。
    const revocation = system.updateRevocationBatches([
      { batchId: 'BATCH-C-MAIN-20261211', reason: 'LATE_ORGANIZER_VOID' },
    ]);
    assert.equal(revocation.version, 2);
    assert.ok(revocation.batches.some((batch) => batch.batchId === 'BATCH-C-MAIN-20261211'));

    const consumed = system.admitWithAttestation(stalePackage, oldAttestation);
    assert.equal(consumed.staleAttestation, true);
    assert.equal(consumed.verification.code, 'E_REVOKED_BATCH');
    assert.equal(consumed.admission.admitted, false);
    assert.equal(consumed.admission.code, 'E_REVOKED_BATCH');

    // 作废拒入不得追加入场流水。
    assert.equal(desk.ledger.entries.length, 2);
    assert.equal(JSON.stringify(desk.ledger.snapshot()[0]), baselineJson);
  });

  await t.test('测试3：单核消防紧急停检锁闭合时立即阻拦，不看余位', () => {
    const lockState = desk.setEmergencyLock(true, '消防紧急停检演练');
    assert.equal(lockState.emergencyLocked, true);

    const freshB = findSample(system, 'valid', 'B', 1).package;
    const result = system.admitPackage(freshB);
    assert.equal(result.verification.valid, true);
    assert.equal(result.admission.admitted, false);
    assert.equal(result.admission.code, 'E_EMERGENCY_STOP');
    assert.equal(result.admission.lockReason, '消防紧急停检演练');
    assert.equal(desk.ledger.entries.length, 2);

    desk.setEmergencyLock(false);
    assert.equal(desk.emergencyLocked, false);
  });

  await t.test('测试4：E区人数触顶挡回，尚有余位的相邻F区顺畅放行', () => {
    const eFirst = findSample(system, 'valid', 'E', 0).package;
    const eFirstResult = system.admitPackage(eFirst);
    assert.equal(eFirstResult.admission.admitted, true);
    assert.equal(eFirstResult.admission.entry.seq, 3);
    assert.equal(eFirstResult.admission.zone.occupied, 2);
    assert.equal(eFirstResult.admission.zone.remaining, 0);

    const eSecond = findSample(system, 'valid', 'E', 1).package;
    const fullResult = system.admitPackage(eSecond);
    assert.equal(fullResult.admission.admitted, false);
    assert.equal(fullResult.admission.code, 'E_ZONE_CAPACITY_FULL');
    assert.equal(fullResult.admission.zone.zoneId, 'E');
    assert.ok(fullResult.admission.adjacentWithSpace.some((zone) => zone.zoneId === 'F'));
    assert.ok(fullResult.admission.adjacentWithSpace.some((zone) => zone.zoneId === 'D'));

    const fAdjacent = findSample(system, 'valid', 'F', 0).package;
    const adjacentResult = system.admitPackage(fAdjacent);
    assert.equal(adjacentResult.admission.admitted, true, adjacentResult.admission.code);
    assert.equal(adjacentResult.admission.entry.seq, 4);
    assert.equal(adjacentResult.admission.entry.zoneId, 'F');
    assert.ok(adjacentResult.admission.zone.remaining > 0);
  });

  await t.test('历史封存：既往入场流水一字不动且哈希链完整、条目冻结', () => {
    const finalSnapshot = desk.ledger.snapshot();
    assert.equal(finalSnapshot.length, 4);
    assert.equal(JSON.stringify(finalSnapshot[0]), baselineJson);
    assert.equal(JSON.stringify(finalSnapshot[0]), JSON.stringify(snapshotAfterUpdate[0]));
    assert.equal(JSON.stringify(finalSnapshot[1]), JSON.stringify(snapshotAfterUpdate[1]));

    const chain = desk.ledger.verifyChain();
    assert.deepEqual(chain, { ok: true, entries: 4, headHash: desk.ledger.chainHead });

    // E区第二次满员与停检/旧态拒入均未写入流水；四条成功流水分别为 B、A改版、E、F。
    assert.deepEqual(desk.ledger.entries.map((entry) => [entry.seq, entry.zoneId, entry.ticketId, entry.packageRevision]), [
      [1, 'B', 'T-B-V01', 1],
      [2, 'A', 'T-A-V01', 2],
      [3, 'E', 'T-E-V01', 1],
      [4, 'F', 'T-F-V01', 1],
    ]);

    assert.throws(() => {
      desk.ledger.entries[0].zoneId = 'HACK';
    }, TypeError);
    assert.equal(typeof desk.ledger.append, 'function');
    assert.equal(typeof desk.ledger.update, 'undefined');
    assert.equal(typeof desk.ledger.remove, 'undefined');
  });
});

test('重复消费同一有效票包被规范拒绝且不重复计数', () => {
  const system = new GateSystem();
  const pkg = findSample(system, 'valid', 'A', 0).package;
  const first = system.admitPackage(pkg);
  const second = system.admitPackage(pkg);
  assert.equal(first.admission.admitted, true);
  assert.equal(second.admission.admitted, false);
  assert.equal(second.admission.code, 'E_TICKET_REPLAYED');
  assert.equal(system.desk.ledger.entries.length, 1);
  assert.equal(system.desk.getZoneState('A').occupied, 1);
});
