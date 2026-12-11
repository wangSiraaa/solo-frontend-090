import { canonicalBytes, sha256Hex } from './canonical.js';

const GENESIS_HASH = '0'.repeat(64);

function entryFingerprint(entryWithoutHash) {
  return sha256Hex(canonicalBytes(entryWithoutHash));
}

/**
 * 单入口入场流水：仅允许 append，条目对象冻结并以哈希链连接。
 * 不提供 update/delete；任何对历史条目的修改都会使 verifyChain 失败。
 */
export class EntryLedger {
  constructor({ gateId = 'GATE-LOCAL-01' } = {}) {
    this.gateId = gateId;
    this.entries = [];
    this.chainHead = GENESIS_HASH;
    this.createdAt = new Date().toISOString();
  }

  append(record) {
    const seq = this.entries.length + 1;
    const entryWithoutHash = {
      seq,
      gateId: this.gateId,
      type: 'ENTRY',
      ...record,
      prevHash: this.chainHead,
    };
    const entryHash = entryFingerprint(entryWithoutHash);
    const entry = Object.freeze({ ...entryWithoutHash, entryHash });
    this.entries.push(entry);
    this.chainHead = entryHash;
    return entry;
  }

  /** 返回历史条目的只读快照，测试可用于证明旧流水字节未变。 */
  snapshot() {
    return this.entries.map((entry) => ({ ...entry }));
  }

  verifyChain() {
    let previousHash = GENESIS_HASH;
    for (const entry of this.entries) {
      const { entryHash, ...withoutHash } = entry;
      const expected = entryFingerprint(withoutHash);
      if (entry.prevHash !== previousHash || entryHash !== expected) {
        return { ok: false, brokenSeq: entry.seq, expectedHash: expected, actualHash: entryHash };
      }
      previousHash = entryHash;
    }
    return { ok: true, entries: this.entries.length, headHash: this.chainHead };
  }

  toJSON() {
    return { gateId: this.gateId, createdAt: this.createdAt, chainHead: this.chainHead, entries: this.entries };
  }
}
