import { signCanonical, verifyCanonical } from './crypto.js';

export const REVOCATION_FORMAT = 'OFFLINE-REVOCATION-LIST/1';

/**
 * 作废批次清单本身也由票务签发密钥签名。
 * 闸机每次扫码都读取进程内最新版本，而不是使用启动时的旧快照。
 */
export function createRevocationList({
  version = 1,
  updatedAt = new Date().toISOString(),
  batches = [],
  keyPair,
}) {
  if (!keyPair?.privateKey) throw new Error('keyPair.privateKey is required');
  const content = {
    format: REVOCATION_FORMAT,
    version,
    updatedAt,
    batches: batches.map((batch) => ({
      batchId: batch.batchId,
      reason: batch.reason ?? 'ORGANIZER_VOID',
      revokedAt: batch.revokedAt ?? updatedAt,
    })),
  };
  const signature = signCanonical(keyPair.privateKey, content);
  return { ...content, signature };
}

export function revocationContent(list) {
  const { signature, ...content } = list;
  return content;
}

export function verifyRevocationList(list, publicKey) {
  if (!list || list.format !== REVOCATION_FORMAT || typeof list.signature !== 'string') {
    return false;
  }
  return verifyCanonical(publicKey, revocationContent(list), list.signature);
}

export function findRevokedBatch(revocationList, batchId) {
  return revocationList?.batches?.find((batch) => batch.batchId === batchId) ?? null;
}

export function isBatchRevoked(revocationList, batchId) {
  return findRevokedBatch(revocationList, batchId) !== null;
}

export function appendRevokedBatches(revocationList, newBatches, keyPair, now = new Date().toISOString()) {
  const existingIds = new Set(revocationList.batches.map((batch) => batch.batchId));
  const merged = [
    ...revocationList.batches.map(({ batchId, reason, revokedAt }) => ({ batchId, reason, revokedAt })),
    ...newBatches
      .filter((batch) => !existingIds.has(batch.batchId))
      .map((batch) => ({
        batchId: batch.batchId,
        reason: batch.reason ?? 'ORGANIZER_VOID',
        revokedAt: batch.revokedAt ?? now,
      })),
  ];
  return createRevocationList({
    version: revocationList.version + 1,
    updatedAt: now,
    batches: merged,
    keyPair,
  });
}
