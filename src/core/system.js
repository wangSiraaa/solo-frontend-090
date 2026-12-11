import { deriveOfflineBundle } from './tickets.js';
import { verifyTicketPackage, inspectOfflineBundle } from './verify.js';
import { AdmissionDesk } from './admission.js';
import { appendRevokedBatches } from './revocation.js';
import { signCanonical } from './crypto.js';
import { canonicalBytes, sha256Hex } from './canonical.js';

export function hashTicketPackage(ticketPackage) {
  return sha256Hex(canonicalBytes(ticketPackage));
}

/**
 * 本机离线检票端总装：持有进程内派生的密钥与36份票包，
 * 组合按需验签、最新作废清单、放行台和不可变流水。
 */
export class GateSystem {
  constructor({ bundle = null, deskOptions = {} } = {}) {
    this.bundle = bundle ?? deriveOfflineBundle();
    this.desk = new AdmissionDesk({
      gateId: deskOptions.gateId ?? 'GATE-LOCAL-01',
      capacities: deskOptions.capacities,
      initialOccupancy: deskOptions.initialOccupancy,
      ledger: deskOptions.ledger,
      now: deskOptions.now,
    });
    this.updatedPackages = new Map();
    this.startedAt = new Date().toISOString();
  }

  verify(ticketPackage, now) {
    return verifyTicketPackage(ticketPackage, {
      publicKey: this.bundle.publicKey,
      revocationList: this.bundle.revocation,
      now,
    });
  }

  admitPackage(ticketPackage, options = {}) {
    const verification = this.verify(ticketPackage, options.now);
    const admission = this.desk.admit(verification, { operatorId: options.operatorId });
    return { verification, admission };
  }

  /** 启动/运维巡检：对36份原始派生票包做整批验签并比对预期三向分类。 */
  runBatchInspection() {
    return inspectOfflineBundle(this.bundle);
  }

  updateRevocationBatches(newBatches) {
    this.bundle.revocation = appendRevokedBatches(
      this.bundle.revocation,
      newBatches,
      this.bundle.keyPair,
    );
    return this.bundle.revocation;
  }

  /**
   * 模拟主办方票包改版：同一 ticketId 生成 revision+1 的新签名包。
   * 旧包仍可作为历史样本，但放行台扫描新包时会在流水中记录新 revision。
   */
  updateTicketPackageRevision(ticketId) {
    const originalSample = this.bundle.samples.find((sample) => sample.package.payload.ticketId === ticketId);
    const previousPackage = this.updatedPackages.get(ticketId) ?? originalSample?.package;
    if (!previousPackage) throw new Error(`Ticket package not found: ${ticketId}`);

    const updatedPayload = {
      ...previousPackage.payload,
      revision: previousPackage.payload.revision + 1,
      revisionUpdatedAt: new Date().toISOString(),
    };
    const updatedPackage = {
      format: previousPackage.format,
      payload: updatedPayload,
      signature: signCanonical(this.bundle.keyPair.privateKey, updatedPayload),
    };
    this.updatedPackages.set(ticketId, updatedPackage);
    return {
      ticketId,
      previousRevision: previousPackage.payload.revision,
      revision: updatedPayload.revision,
      previousPackage,
      package: updatedPackage,
    };
  }

  getPackageForScan(ticketId) {
    return this.updatedPackages.get(ticketId)
      ?? this.bundle.samples.find((sample) => sample.package.payload.ticketId === ticketId)?.package
      ?? null;
  }

  /**
   * 旧态核验凭证消费：凭证绑定票包哈希与作废清单版本。
   * 版本滞后或票包变化时绝不沿用旧放行结论，立即按最新清单重新按需验签。
   */
  createAttestation(ticketPackage) {
    const result = this.verify(ticketPackage);
    return Object.freeze({
      attestationVersion: 1,
      ticketHash: hashTicketPackage(ticketPackage),
      ticketId: result.ticketId,
      validAtCreation: result.valid,
      codeAtCreation: result.code,
      revocationVersion: this.bundle.revocation.version,
      createdAt: result.checkedAt,
    });
  }

  admitWithAttestation(ticketPackage, attestation, options = {}) {
    const currentHash = hashTicketPackage(ticketPackage);
    const stale = !attestation
      || attestation.attestationVersion !== 1
      || attestation.ticketHash !== currentHash
      || attestation.revocationVersion !== this.bundle.revocation.version;

    // 无论凭证是否新鲜，过闸主路径都重新执行单包验签与最新作废比对。
    const verification = this.verify(ticketPackage, options.now);
    const admission = this.desk.admit(verification, { operatorId: options.operatorId });
    return {
      staleAttestation: stale,
      attestation,
      verification,
      admission,
    };
  }

  getPublicMeta() {
    return {
      service: 'offline-arena-gate',
      startedAt: this.startedAt,
      algorithm: 'Ed25519',
      keyFingerprint: this.bundle.keyFingerprint,
      packageRevision: this.bundle.packageRevision,
      revocationVersion: this.bundle.revocation.version,
      revocationUpdatedAt: this.bundle.revocation.updatedAt,
      sampleTotal: this.bundle.samples.length,
      zones: this.bundle.zones.map(({ id, name, adjacent }) => ({ id, name, adjacent })),
    };
  }

  getDemoSamples() {
    return this.bundle.samples.map((sample) => ({
      id: sample.id,
      kind: sample.kind,
      label: sample.label,
      zoneId: sample.zoneId,
      sessionId: sample.sessionId,
      batchId: sample.batchId,
      package: sample.package,
    }));
  }
}

export function createGateSystem(options = {}) {
  return new GateSystem(options);
}
