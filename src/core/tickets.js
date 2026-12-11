import { randomBytes } from 'node:crypto';
import { signCanonical, generateTicketKeyPair, publicKeyFingerprint } from './crypto.js';
import { createRevocationList } from './revocation.js';
import { canonicalBytes, byteDifferenceCount } from './canonical.js';

export const TICKET_PACKAGE_FORMAT = 'OFFLINE-ARENA-TICKET/1';
export const TICKET_PAYLOAD_FORMAT = 'OFFLINE-ARENA-TICKET-BODY/1';

/** 六个分区构成环形相邻关系；容留上限可由放行台按现场闸机计数覆盖。 */
export const ZONES = [
  { id: 'A', name: 'A分区（东一）', adjacent: ['B', 'F'], capacity: 1200 },
  { id: 'B', name: 'B分区（东二）', adjacent: ['A', 'C'], capacity: 1200 },
  { id: 'C', name: 'C分区（南一）', adjacent: ['B', 'D'], capacity: 1200 },
  { id: 'D', name: 'D分区（南二）', adjacent: ['C', 'E'], capacity: 1200 },
  { id: 'E', name: 'E分区（西一）', adjacent: ['D', 'F'], capacity: 1200 },
  { id: 'F', name: 'F分区（西二）', adjacent: ['E', 'A'], capacity: 1200 },
];

export const ZONE_MAP = new Map(ZONES.map((zone) => [zone.id, zone]));

export const SAMPLE_COUNTS = Object.freeze({
  zones: ZONES.length,
  validPerZone: 4,
  tamperedPerZone: 1,
  revokedPerZone: 1,
  total: ZONES.length * 6,
});

export function defaultTimeWindow(now = Date.now()) {
  return {
    issuedAt: new Date(now - 60 * 60 * 1000).toISOString(),
    validFrom: new Date(now - 10 * 60 * 1000).toISOString(),
    validUntil: new Date(now + 4 * 60 * 60 * 1000).toISOString(),
  };
}

export function buildTicketPayload(input) {
  const zone = ZONE_MAP.get(input.zoneId);
  if (!zone) throw new Error(`Unknown zone: ${input.zoneId}`);
  const window = input.timeWindow ?? defaultTimeWindow(input.now ?? Date.now());
  return {
    format: TICKET_PAYLOAD_FORMAT,
    ticketId: input.ticketId,
    revision: Number.isInteger(input.revision) ? input.revision : 1,
    zoneId: zone.id,
    zoneName: zone.name,
    sessionId: input.sessionId ?? 'SHOW-20261211-1930',
    sessionLabel: input.sessionLabel ?? '2026-12-11 19:30 演唱会场次',
    batchId: input.batchId,
    seat: input.seat,
    entranceId: input.entranceId ?? `GATE-${zone.id}-01`,
    holderRef: input.holderRef ?? `H-${randomBytes(6).toString('hex')}`,
    issuedAt: input.issuedAt ?? window.issuedAt,
    validFrom: input.validFrom ?? window.validFrom,
    validUntil: input.validUntil ?? window.validUntil,
    nonce: input.nonce ?? randomBytes(8).toString('hex'),
  };
}

export function issueTicketPackage({ keyPair, ...payloadInput }) {
  const payload = buildTicketPayload(payloadInput);
  const signature = signCanonical(keyPair.privateKey, payload);
  return {
    format: TICKET_PACKAGE_FORMAT,
    payload,
    signature,
  };
}

/**
 * 在已签名票包的 canonical 正文中翻转一个 ASCII 字节，再保留原签名。
 * 用于生成“正文遭单字节篡改”的真实异常样本；返回逐字节差异数供测试核验。
 */
export function createSingleByteTamperedPackage(originalPackage, needle, replacementByte = 0x32) {
  const originalBytes = canonicalBytes(originalPackage.payload);
  const mutatedBytes = Buffer.from(originalBytes);
  const needleBytes = Buffer.from(needle, 'ascii');
  const needlePosition = mutatedBytes.indexOf(needleBytes);
  if (needlePosition < 0) {
    throw new Error(`Tamper marker not found: ${needle}`);
  }
  const offset = needlePosition + needleBytes.length - 1;
  const beforeByte = mutatedBytes[offset];
  mutatedBytes[offset] = replacementByte;
  const tamperedPayload = JSON.parse(mutatedBytes.toString('utf8'));
  const tamperedPackage = {
    format: originalPackage.format,
    payload: tamperedPayload,
    signature: originalPackage.signature,
  };
  return {
    package: tamperedPackage,
    mutation: {
      needle,
      offset,
      beforeByte,
      afterByte: replacementByte,
      changedBytes: byteDifferenceCount(originalBytes, canonicalBytes(tamperedPayload)),
    },
  };
}

/**
 * 进程起盘时动态派生密钥对、作废清单和恰好36份分区票包。
 * 24份正常有效、6份单字节篡改、6份落入作废清单。
 */
export function deriveOfflineBundle({ keyPair, now = new Date() } = {}) {
  const actualKeyPair = keyPair ?? generateTicketKeyPair();
  const nowMs = now instanceof Date ? now.getTime() : now;
  const revocationBatches = [];
  const samples = [];
  let sequence = 0;

  const pushSample = (sample) => {
    sequence += 1;
    samples.push({ sequence, ...sample });
  };

  for (const zone of ZONES) {
    const mainBatchId = `BATCH-${zone.id}-MAIN-20261211`;

    for (let index = 1; index <= SAMPLE_COUNTS.validPerZone; index += 1) {
      const ticketId = `T-${zone.id}-V${String(index).padStart(2, '0')}`;
      const seat = `${zone.id}-${String(index).padStart(2, '0')}-${String(100 + index)}`;
      const ticketPackage = issueTicketPackage({
        keyPair: actualKeyPair,
        ticketId,
        zoneId: zone.id,
        batchId: mainBatchId,
        seat,
        now: nowMs,
      });
      pushSample({
        id: `S-${String(sequence + 1).padStart(3, '0')}`,
        kind: 'valid',
        label: `${zone.name} · 正常票 ${index}`,
        expectedCode: 'OK',
        zoneId: zone.id,
        sessionId: 'SHOW-20261211-1930',
        batchId: mainBatchId,
        package: ticketPackage,
      });
    }

    const tamperNeedle = `${zone.id}-T-001`;
    const tamperedBase = issueTicketPackage({
      keyPair: actualKeyPair,
      ticketId: `T-${zone.id}-TAMPER-01`,
      zoneId: zone.id,
      batchId: `BATCH-${zone.id}-TAMPER-SAMPLE`,
      seat: tamperNeedle,
      now: nowMs,
    });
    const tampered = createSingleByteTamperedPackage(tamperedBase, tamperNeedle, 0x32);
    pushSample({
      id: `S-${String(sequence + 1).padStart(3, '0')}`,
      kind: 'tampered',
      label: `${zone.name} · 单字节篡改样本`,
      expectedCode: 'E_SIGNATURE_INVALID',
      zoneId: zone.id,
      sessionId: 'SHOW-20261211-1930',
      batchId: tampered.package.payload.batchId,
      package: tampered.package,
      mutation: tampered.mutation,
    });

    const revokedBatchId = `BATCH-${zone.id}-VOID-20261211`;
    revocationBatches.push({
      batchId: revokedBatchId,
      reason: 'ORGANIZER_VOID',
      revokedAt: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
    });
    const revokedPackage = issueTicketPackage({
      keyPair: actualKeyPair,
      ticketId: `T-${zone.id}-R01`,
      zoneId: zone.id,
      batchId: revokedBatchId,
      seat: `${zone.id}-R-001`,
      now: nowMs,
    });
    pushSample({
      id: `S-${String(sequence + 1).padStart(3, '0')}`,
      kind: 'revoked',
      label: `${zone.name} · 主办方作废批次票`,
      expectedCode: 'E_REVOKED_BATCH',
      zoneId: zone.id,
      sessionId: 'SHOW-20261211-1930',
      batchId: revokedBatchId,
      package: revokedPackage,
    });
  }

  const revocation = createRevocationList({
    version: 1,
    updatedAt: new Date(nowMs).toISOString(),
    batches: revocationBatches,
    keyPair: actualKeyPair,
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    keyPair: actualKeyPair,
    publicKey: actualKeyPair.publicKey,
    keyFingerprint: publicKeyFingerprint(actualKeyPair.publicKey),
    packageRevision: 1,
    revocation,
    zones: ZONES,
    samples,
    packages: samples.map((sample) => sample.package),
    counts: { ...SAMPLE_COUNTS, valid: 24, tampered: 6, revoked: 6 },
  };
}
