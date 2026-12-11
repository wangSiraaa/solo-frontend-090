import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server/server.js';
import { GateSystem } from '../src/core/system.js';

async function readResponse(response) {
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 静态资源测试不需要JSON */ }
  return { response, text, json };
}

test('HTTP 服务：观众冷启动不预载运维组件，入口小于130KiB且接口信息隔离', async (t) => {
  const system = new GateSystem();
  const { server } = createServer(system);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path) => readResponse(await fetch(`${base}${path}`));
  const postJson = async (path, body) => readResponse(await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  const index = await get('/');
  assert.equal(index.response.status, 200);
  assert.match(index.text, /<script[^>]+src="\/audience\.js"/);
  assert.doesNotMatch(index.text, /<script[^>]+(?:src|href)="[^"]*(?:ops|desk)\.js"/);
  assert.doesNotMatch(index.text, /<link[^>]+rel="modulepreload"[^>]+(?:ops|desk)\.js/);
  assert.match(index.response.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(index.response.headers.get('x-content-type-options'), 'nosniff');

  const audienceEntry = await get('/audience.js');
  assert.equal(audienceEntry.response.status, 200);
  assert.equal(audienceEntry.response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const apiEntry = await get('/api.js');
  const initialJsBytes = Buffer.byteLength(audienceEntry.text, 'utf8')
    + Buffer.byteLength(apiEntry.text, 'utf8');
  assert.ok(audienceEntry.text.length > 0);
  assert.ok(initialJsBytes <= 130 * 1024, `initial JS entry is ${initialJsBytes} bytes`);
  assert.match(audienceEntry.text, /await import\('\.\/ops\.js'\)/);
  assert.match(audienceEntry.text, /await import\('\.\/desk\.js'\)/);
  assert.doesNotMatch(audienceEntry.text, /^\s*import\s+[^;]*from\s+['"]\.\/ops\.js['"]/m);
  assert.doesNotMatch(audienceEntry.text, /^\s*import\s+[^;]*from\s+['"]\.\/desk\.js['"]/m);

  for (const chunk of ['/api.js', '/desk.js', '/ops.js', '/styles.css']) {
    const asset = await get(chunk);
    assert.equal(asset.response.status, 200, `${chunk} should be served`);
  }

  const samplesResponse = await get('/api/demo/samples');
  assert.equal(samplesResponse.json.samples.length, 36);
  const samples = samplesResponse.json.samples;
  const tampered = samples.find((sample) => sample.kind === 'tampered');
  const revoked = samples.find((sample) => sample.kind === 'revoked');
  const validB = samples.find((sample) => sample.kind === 'valid' && sample.zoneId === 'B');

  const tamperedVerify = await postJson('/api/verify', { package: tampered.package });
  assert.equal(tamperedVerify.response.status, 200);
  assert.equal(tamperedVerify.json.result.valid, false);
  assert.equal(tamperedVerify.json.result.code, 'E_SIGNATURE_INVALID');
  assert.doesNotMatch(tamperedVerify.text, /\/workspace\/src/);
  assert.doesNotMatch(tamperedVerify.text, /stack/i);
  assert.doesNotMatch(tamperedVerify.text, /BEGIN [A-Z ]*PRIVATE KEY/);
  assert.equal(tamperedVerify.json.result.operatorMessage, undefined);
  assert.equal(tamperedVerify.json.result.revokedBatch, undefined);
  assert.equal(tamperedVerify.json.result.batchId, undefined);

  const revokedVerify = await postJson('/api/verify', { package: revoked.package });
  assert.equal(revokedVerify.json.result.valid, false);
  assert.equal(revokedVerify.json.result.code, 'E_REVOKED_BATCH');
  assert.equal(revokedVerify.json.result.message, '该票属于已作废批次，本次不予入场。');
  assert.equal(revokedVerify.json.result.revokedBatch, undefined);

  const validVerify = await postJson('/api/verify', { package: validB.package });
  assert.equal(validVerify.json.result.valid, true);
  assert.equal(validVerify.json.result.code, 'OK');
  assert.equal(validVerify.json.result.zoneId, 'B');

  const batchCheck = await postJson('/api/ops/batch-check', {});
  assert.equal(batchCheck.json.report.total, 36);
  assert.equal(batchCheck.json.report.allMatched, true);
  assert.equal(batchCheck.json.report.revokedBatches.length, 6);
  assert.ok(batchCheck.json.report.revokedBatches.some((batch) => batch.batchId === 'BATCH-A-VOID-20261211'));
  assert.match(batchCheck.text, /E_SIGNATURE_INVALID/);
  assert.match(batchCheck.text, /E_REVOKED_BATCH/);
  assert.doesNotMatch(batchCheck.text, /BEGIN [A-Z ]*PRIVATE KEY/);
  assert.doesNotMatch(batchCheck.text, /\/workspace\/src/);

  const overview = await get('/api/ops/overview');
  assert.equal(overview.response.status, 200);
  assert.ok(overview.json.revocation.batches.length >= 6);
  assert.doesNotMatch(JSON.stringify(overview.json), /BEGIN [A-Z ]*PRIVATE KEY/);

  const traversal = await get('/%2e%2e%2f%2e%2e%2fpackage.json');
  assert.notEqual(traversal.response.status, 200);
  assert.doesNotMatch(traversal.text, /"name"\s*:\s*"offline-arena-gate-090"/);

  const admitA = samples.find((sample) => sample.kind === 'valid' && sample.zoneId === 'A');
  const admitOk = await postJson('/api/desk/admit', { package: admitA.package });
  assert.equal(admitOk.json.admission.admitted, true);
  assert.equal(admitOk.json.admission.entry.seq, 1);
  assert.equal(admitOk.json.admission.entry.sessionId, admitA.sessionId);
  assert.equal(admitOk.json.admission.entry.batchId, admitA.batchId);

  await postJson('/api/desk/lock', { locked: true, reason: 'HTTP消防锁测试' });
  const lockedAdmit = await postJson('/api/desk/admit', { package: validB.package });
  assert.equal(lockedAdmit.json.admission.admitted, false);
  assert.equal(lockedAdmit.json.admission.code, 'E_EMERGENCY_STOP');
  await postJson('/api/desk/lock', { locked: false });

  const state = await get('/api/desk/state');
  assert.equal(state.json.state.ledger.entries.length, 1);
  assert.equal(state.json.state.emergencyLocked, false);

  const badBody = await fetch(`${base}/api/verify`, { method: 'POST', body: 'not-json' });
  assert.equal(badBody.status, 400);
});
