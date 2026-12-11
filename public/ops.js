import { api, createElement as el, clearNode, formatDateTime, shortHash } from './api.js';

const CODE_GUIDE = [
  ['OK', '签名、时效、分区与作废清单均通过'],
  ['E_SIGNATURE_INVALID', 'Ed25519 签名不匹配，通常表示正文单字节或更大范围篡改'],
  ['E_REVOKED_BATCH', '票包批次命中最新作废清单'],
  ['E_PACKAGE_MALFORMED', '票包结构、必填字段或 JSON 不合法'],
  ['E_REVOCATION_LIST_INVALID', '作废清单自身签名/结构校验失败'],
  ['E_TICKET_NOT_VALID_YET', '票包尚未到达 validFrom'],
  ['E_TICKET_EXPIRED', '票包已超过 validUntil'],
  ['E_ZONE_UNKNOWN', '票包分区不在本机分区表'],
  ['E_TICKET_REPLAYED', '同一票号已在本入口流水消费'],
  ['E_EMERGENCY_STOP', '单核消防紧急停检锁闭合'],
  ['E_ZONE_CAPACITY_FULL', '目标分区实时容留达到上限'],
];

function kindBadge(kind) {
  const map = {
    valid: ['ok', '正常'],
    tampered: ['fail', '篡改'],
    revoked: ['warn', '作废'],
  };
  const [className, text] = map[kind] ?? ['warn', kind];
  return el('span', { className: `badge ${className}`, text });
}

function codeBadge(code, valid) {
  return el('span', { className: `badge ${valid ? 'ok' : code === 'E_REVOKED_BATCH' ? 'warn' : 'fail'}`, className2: undefined, text: code });
}

export function mountOps(root) {
  let disposed = false;
  const metaGrid = el('div', { className: 'grid grid-4' });
  const revocationBody = el('tbody');
  const reportBody = el('tbody');
  const ledgerBody = el('tbody');
  const reportSummary = el('div', { className: 'pill-list' });
  const runButton = el('button', {
    className: 'primary',
    text: '重新执行 36 份批量核验',
    events: { click: () => runBatch() },
  });
  const batchTime = el('span', { className: 'chip', text: '批量耗时：- ms' });
  const batchState = el('div');

  const batchIdInput = el('input', { attrs: { value: 'BATCH-OPERATOR-UPDATE-001', 'aria-label': '新增失效批次号' } });
  const reasonInput = el('input', { attrs: { value: 'OPERATOR_REVOKED', 'aria-label': '作废原因' } });
  const addButton = el('button', {
    text: '发布作废清单新版本',
    events: { click: () => addRevocation() },
  });
  const opsNotice = el('div');

  function notice(type, message) {
    clearNode(opsNotice);
    opsNotice.append(el('div', { className: `notice ${type}`, text: message }));
  }

  function renderMeta(meta, counts, chain) {
    clearNode(metaGrid);
    const metrics = [
      ['签名算法', meta.algorithm],
      ['公钥指纹', shortHash(meta.keyFingerprint, 24)],
      ['作废清单版本', `v${meta.revocationVersion} · ${formatDateTime(meta.revocationUpdatedAt)}`],
      ['派生票包', `${meta.sampleTotal} 份（${counts.valid} 正常 / ${counts.tampered} 篡改 / ${counts.revoked} 作废）`],
      ['流水哈希链', chain?.ok ? `完整 · ${chain.entries} 条` : '断裂'],
    ];
    for (const [label, value] of metrics) {
      metaGrid.append(el('div', { className: 'metric', children: [
        el('div', { className: 'label', text: label }),
        el('div', { className: 'value', style: 'font-size:15px;word-break:break-all', text: value }),
      ] }));
    }
  }

  function renderRevocations(revocation) {
    clearNode(revocationBody);
    for (const batch of revocation.batches) {
      revocationBody.append(el('tr', { children: [
        el('td', { className: 'mono', children: [el('strong', { text: batch.batchId })] }),
        el('td', { className: 'mono', text: batch.reason }),
        el('td', { className: 'mono', text: formatDateTime(batch.revokedAt) }),
        el('td', { text: '36份基线样本中的作废票批次' }),
      ] }));
    }
  }

  function renderReport(report) {
    clearNode(reportBody);
    clearNode(reportSummary);
    batchTime.textContent = `批量耗时：${report.elapsedMs.toFixed(2)} ms / 红线 200 ms`;
    for (const [code, count] of Object.entries(report.summary)) {
      reportSummary.append(el('span', { className: `chip code ${code === 'OK' ? 'pass' : 'deny'}`, text: `${code}: ${count}` }));
    }
    for (const row of report.rows) {
      const actual = row.actual;
      reportBody.append(el('tr', { children: [
        el('td', { className: 'mono', text: String(row.index).padStart(2, '0') }),
        el('td', { text: row.label, children: [kindBadge(row.kind)] }),
        el('td', { className: 'mono', text: row.zoneId }),
        el('td', { className: 'mono', text: row.sessionId }),
        el('td', { className: 'mono', text: row.batchId }),
        el('td', { children: [codeBadge(actual.code, actual.valid)] }),
        el('td', { className: 'small muted', text: actual.operatorMessage ?? '' }),
        el('td', { children: [el('span', { className: `badge ${row.matched ? 'ok' : 'fail'}`, text: row.matched ? '符合预期' : '异常' })] }),
      ] }));
    }
    clearNode(batchState);
    batchState.append(el('div', {
      className: `notice ${report.allMatched ? 'success' : 'warn'}`,
      text: report.allMatched
        ? '三向实检全部符合预期：24份正常票通过，6份单字节篡改与6份作废批次均被规范拒绝。'
        : '当前清单/票包状态已偏离初始三向基线（例如已追加作废批次），请对照每行实际码与预期码排查。',
    }));
  }

  function renderLedger(entries, chain) {
    clearNode(ledgerBody);
    const recent = [...(entries ?? [])].reverse().slice(0, 20);
    if (recent.length === 0) {
      ledgerBody.append(el('tr', { children: [el('td', { attrs: { colspan: '8' }, className: 'empty', text: '暂无入场流水' })] }));
      return;
    }
    for (const entry of recent) {
      ledgerBody.append(el('tr', { children: [
        el('td', { className: 'mono', text: String(entry.seq) }),
        el('td', { className: 'mono', text: formatDateTime(entry.admittedAt) }),
        el('td', { className: 'mono', text: entry.ticketId }),
        el('td', { text: entry.zoneId }),
        el('td', { className: 'mono', text: entry.batchId }),
        el('td', { className: 'mono', text: `v${entry.packageRevision}` }),
        el('td', { className: 'mono', text: shortHash(entry.entryHash, 12) }),
        el('td', { children: [el('span', { className: chain?.ok ? 'badge ok' : 'badge fail', text: chain?.ok ? '链上完整' : '链断裂' })] }),
      ] }));
    }
  }

  async function loadOverview() {
    try {
      const data = await api('/api/ops/overview');
      if (disposed) return;
      renderMeta(data.meta, data.counts, data.chain);
      renderRevocations(data.revocation);
      renderLedger(data.ledger.entries, data.chain);
    } catch (error) {
      notice('error', `运维总览加载失败：${error.message}`);
    }
  }

  async function runBatch() {
    runButton.disabled = true;
    runButton.textContent = '批量核验中…';
    try {
      const data = await api('/api/ops/batch-check', { method: 'POST' });
      if (!disposed) renderReport(data.report);
    } catch (error) {
      notice('error', `批量核验失败：${error.message}`);
    } finally {
      runButton.disabled = false;
      runButton.textContent = '重新执行 36 份批量核验';
    }
  }

  async function addRevocation() {
    const batchId = batchIdInput.value.trim();
    if (!batchId) {
      notice('warn', '请填写失效批次号。');
      return;
    }
    addButton.disabled = true;
    try {
      const data = await api('/api/ops/revocation/add', {
        method: 'POST',
        body: { batches: [{ batchId, reason: reasonInput.value.trim() || 'OPERATOR_REVOKED' }] },
      });
      if (disposed) return;
      renderRevocations(data.revocation);
      notice('success', `作废清单已发布 v${data.revocation.version}，下一次扫码立即生效。`);
      await runBatch();
      await loadOverview();
    } catch (error) {
      notice('error', `清单更新失败：${error.message}`);
    } finally {
      addButton.disabled = false;
    }
  }

  root.append(
    el('section', { className: 'card stack', children: [
      el('div', { className: 'notice info', text: '运维排查组件仅在点击“运维排查”后动态加载；观众主屏冷启动不会请求本模块。本页展示失效批次号、规范拒绝码、36份逐包结果与哈希链，不展示私钥、源码路径或错误堆栈。' }),
      opsNotice,
      metaGrid,
    ] }),
    el('section', { className: 'card stack', children: [
      el('div', { className: 'section-title', children: [
        el('h2', { text: '作废批次清单（运维明确列号）' }),
        el('div', { className: 'row', children: [batchIdInput, reasonInput, addButton] }),
      ] }),
      el('div', { className: 'table-wrap', children: [
        el('table', { children: [
          el('thead', { children: [el('tr', { children: ['失效批次号', '作废原因', '作废时间', '备注'].map((text) => el('th', { text })) })] }),
          revocationBody,
        ] }),
      ] }),
    ] }),
    el('section', { className: 'card stack', children: [
      el('div', { className: 'section-title', children: [
        el('div', { children: [el('h2', { text: '36 份票务包三向实检' }), reportSummary] }),
        el('div', { className: 'row', children: [batchTime, runButton] }),
      ] }),
      batchState,
      el('div', { className: 'table-wrap', children: [
        el('table', { children: [
          el('thead', { children: [el('tr', { children: ['#', '样本', '分区', '场次', '批次', '规范码', '运维说明', '预期判定'].map((text) => el('th', { text })) })] }),
          reportBody,
        ] }),
      ] }),
    ] }),
    el('section', { className: 'card stack', children: [
      el('h2', { text: '规范拒绝码字典' }),
      el('div', { className: 'table-wrap', children: [
        el('table', { children: [
          el('thead', { children: [el('tr', { children: ['拒绝码', '含义与处置'].map((text) => el('th', { text })) })] }),
          el('tbody', { children: CODE_GUIDE.map(([code, meaning]) => el('tr', { children: [
            el('td', { className: 'mono', children: [el('strong', { text: code })] }),
            el('td', { text: meaning }),
          ] })) }),
        ] }),
      ] }),
    ] }),
    el('section', { className: 'card stack', children: [
      el('h2', { text: '最近入场流水与封存校验' }),
      el('div', { className: 'table-wrap', children: [
        el('table', { children: [
          el('thead', { children: [el('tr', { children: ['序号', '时间', '票号', '分区', '批次', '改版', '哈希', '链状态'].map((text) => el('th', { text })) })] }),
          ledgerBody,
        ] }),
      ] }),
    ] }),
  );

  loadOverview();
  runBatch();

  return () => { disposed = true; };
}
