import { performance } from 'node:perf_hooks';
import { verifyCanonical } from './crypto.js';
import {
  TICKET_PACKAGE_FORMAT,
  TICKET_PAYLOAD_FORMAT,
  ZONE_MAP,
} from './tickets.js';
import { verifyRevocationList, findRevokedBatch } from './revocation.js';

export const REJECT_CODES = Object.freeze({
  OK: { httpStatus: 200, audience: '核验通过，请按分区指引入场。', operator: '验签、时效与作废清单均通过。' },
  E_PACKAGE_MALFORMED: { httpStatus: 400, audience: '票包无法识别，请联系现场工作人员。', operator: '票包结构或必填字段不合法。' },
  E_SIGNATURE_INVALID: { httpStatus: 403, audience: '票包校验失败，本次不予入场。', operator: 'Ed25519 签名不匹配，正文可能被单字节或更多内容篡改。' },
  E_REVOCATION_LIST_INVALID: { httpStatus: 503, audience: '本机核验清单暂不可用，请联系现场工作人员。', operator: '作废清单签名或结构校验失败。' },
  E_REVOKED_BATCH: { httpStatus: 403, audience: '该票属于已作废批次，本次不予入场。', operator: '票包批次命中最新作废清单。' },
  E_TICKET_NOT_VALID_YET: { httpStatus: 403, audience: '该票尚未到有效时间。', operator: '当前时间早于 validFrom。' },
  E_TICKET_EXPIRED: { httpStatus: 403, audience: '该票已超过有效时间。', operator: '当前时间晚于 validUntil。' },
  E_ZONE_UNKNOWN: { httpStatus: 403, audience: '票包分区信息无效。', operator: 'payload.zoneId 不在本机分区表。' },
  E_TICKET_REPLAYED: { httpStatus: 409, audience: '该票已完成入场核验。', operator: 'ticketId 在本入口流水内重复消费。' },
  E_EMERGENCY_STOP: { httpStatus: 409, audience: '消防紧急停检已启动，本入口暂停放行。', operator: '单核消防紧急停检锁处于闭合状态。' },
  E_ZONE_CAPACITY_FULL: { httpStatus: 409, audience: '该分区实时容留已达上限，请前往邻近有余位分区。', operator: 'zoneId 当前人数达到 capacity。' },
});

function resultBase(packageOrPayload) {
  const payload = packageOrPayload?.payload ?? packageOrPayload;
  return {
    ticketId: payload?.ticketId ?? null,
    revision: Number.isInteger(payload?.revision) ? payload.revision : null,
    zoneId: payload?.zoneId ?? null,
    zoneName: payload?.zoneName ?? null,
    sessionId: payload?.sessionId ?? null,
    sessionLabel: payload?.sessionLabel ?? null,
    batchId: payload?.batchId ?? null,
  };
}

function deny(code, pkg, extra = {}) {
  const definition = REJECT_CODES[code] ?? REJECT_CODES.E_PACKAGE_MALFORMED;
  return {
    valid: false,
    code,
    safeMessage: definition.audience,
    operatorMessage: definition.operator,
    checkedAt: new Date().toISOString(),
    ...resultBase(pkg),
    ...extra,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 过闸瞬间按需单包验签，并立即比对进程内最新作废清单。
 * 不使用可能滞后的预验签“放行结论”；启动批验只用于基线巡检和性能证明。
 */
export function verifyTicketPackage(ticketPackage, { publicKey, revocationList, now = new Date() } = {}) {
  const checkedAt = new Date(now instanceof Date ? now.getTime() : now);
  try {
    if (!isPlainObject(ticketPackage)
      || ticketPackage.format !== TICKET_PACKAGE_FORMAT
      || !isPlainObject(ticketPackage.payload)
      || typeof ticketPackage.signature !== 'string') {
      return deny('E_PACKAGE_MALFORMED', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }

    const payload = ticketPackage.payload;
    if (payload.format !== TICKET_PAYLOAD_FORMAT
      || typeof payload.ticketId !== 'string'
      || typeof payload.zoneId !== 'string'
      || typeof payload.batchId !== 'string'
      || typeof payload.validFrom !== 'string'
      || typeof payload.validUntil !== 'string') {
      return deny('E_PACKAGE_MALFORMED', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }

    if (!verifyCanonical(publicKey, payload, ticketPackage.signature)) {
      return deny('E_SIGNATURE_INVALID', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }

    if (!verifyRevocationList(revocationList, publicKey)) {
      return deny('E_REVOCATION_LIST_INVALID', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }

    const revokedBatch = findRevokedBatch(revocationList, payload.batchId);
    if (revokedBatch) {
      return deny('E_REVOKED_BATCH', ticketPackage, {
        checkedAt: checkedAt.toISOString(),
        revokedBatch: {
          batchId: revokedBatch.batchId,
          reason: revokedBatch.reason,
          revokedAt: revokedBatch.revokedAt,
        },
      });
    }

    if (!ZONE_MAP.has(payload.zoneId)) {
      return deny('E_ZONE_UNKNOWN', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }

    const nowMs = checkedAt.getTime();
    const validFromMs = Date.parse(payload.validFrom);
    const validUntilMs = Date.parse(payload.validUntil);
    if (Number.isFinite(validFromMs) && nowMs < validFromMs) {
      return deny('E_TICKET_NOT_VALID_YET', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }
    if (Number.isFinite(validUntilMs) && nowMs > validUntilMs) {
      return deny('E_TICKET_EXPIRED', ticketPackage, { checkedAt: checkedAt.toISOString() });
    }

    return {
      valid: true,
      code: 'OK',
      safeMessage: REJECT_CODES.OK.audience,
      operatorMessage: REJECT_CODES.OK.operator,
      checkedAt: checkedAt.toISOString(),
      ...resultBase(ticketPackage),
    };
  } catch {
    // 任何解析/编码异常都转换为规范拒绝码；不向观众端回传异常对象或堆栈。
    return deny('E_PACKAGE_MALFORMED', ticketPackage, { checkedAt: checkedAt.toISOString() });
  }
}

/** 整批预验签/巡检：只返回规范结果，不把异常堆栈带出核心层。 */
export function verifyBatch(packages, options = {}) {
  const started = performance.now();
  const results = packages.map((ticketPackage) => verifyTicketPackage(ticketPackage, options));
  const elapsedMs = performance.now() - started;
  const summary = results.reduce((acc, result) => {
    acc[result.code] = (acc[result.code] ?? 0) + 1;
    return acc;
  }, {});
  return {
    total: packages.length,
    elapsedMs,
    results,
    summary,
  };
}

/** 给运维排查页使用的36份三向实检报告，保留样本标签与失效批次号。 */
export function inspectOfflineBundle(bundle) {
  const batchReport = verifyBatch(bundle.packages, {
    publicKey: bundle.publicKey,
    revocationList: bundle.revocation,
  });
  const rows = bundle.samples.map((sample, index) => ({
    index: index + 1,
    sampleId: sample.id,
    kind: sample.kind,
    label: sample.label,
    expectedCode: sample.expectedCode,
    zoneId: sample.zoneId,
    sessionId: sample.sessionId,
    batchId: sample.batchId,
    mutation: sample.mutation ?? null,
    actual: batchReport.results[index],
    matched: batchReport.results[index].code === sample.expectedCode,
  }));
  return {
    total: rows.length,
    elapsedMs: batchReport.elapsedMs,
    summary: batchReport.summary,
    allMatched: rows.every((row) => row.matched),
    rows,
    revokedBatches: bundle.revocation.batches.map((batch) => ({ ...batch })),
    revocationVersion: bundle.revocation.version,
  };
}
