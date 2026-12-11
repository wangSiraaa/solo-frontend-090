import { api, createElement as el, clearNode, formatDateTime, shortHash } from './api.js';

export function mountDesk(root) {
  let disposed = false;
  let pollTimer = null;
  let samples = [];
  let lockedState = false;
  const updatedPackages = new Map();
  const zoneRefs = new Map();

  const noticeBox = el('div');
  const lockButton = el('button', { className: 'danger', text: '闭合消防紧急停检锁' });
  const lockStatus = el('span', { className: 'chip deny', text: '停检锁：断开' });
  const refreshButton = el('button', { text: '刷新放行台状态', events: { click: () => refreshState() } });
  const chainBadge = el('span', { className: 'badge ok', text: '流水哈希链校验中…' });

  const zonesGrid = el('div', { className: 'grid grid-3' });
  const sampleSelect = el('select', { attrs: { 'aria-label': '选择票包' } });
  const rawInput = el('textarea', {
    attrs: { placeholder: '粘贴票包 JSON 后可直接放行…', 'aria-label': '粘贴票包 JSON' },
  });
  const ticketUpdateSelect = el('select', { attrs: { 'aria-label': '选择需要改版的票号' } });
  const updateButton = el('button', {
    text: '推送票包改版',
    events: { click: () => publishPackageUpdate() },
  });
  const admitButton = el('button', {
    className: 'primary',
    text: '核验并放行',
    events: { click: () => admitSelected() },
  });
  const admissionBox = el('div', { className: 'empty', text: '尚未执行放行；通过验签后将在此显示场次、批次与流水号。' });

  const ledgerBody = el('tbody');

  function notice(type, message) {
    clearNode(noticeBox);
    noticeBox.append(el('div', { className: `notice ${type}`, text: message }));
  }

  function renderLock(state) {
    lockedState = state.emergencyLocked;
    lockButton.textContent = lockedState ? '解除消防紧急停检锁' : '闭合消防紧急停检锁';
    lockButton.className = lockedState ? 'success' : 'danger';
    lockStatus.textContent = lockedState
      ? `停检锁：闭合（${state.emergencyReason ?? '消防紧急'}）`
      : '停检锁：断开';
    lockStatus.className = `chip ${lockedState ? 'deny' : 'pass'}`;
  }

  function renderChain(chain) {
    if (chain?.ok) {
      chainBadge.textContent = `流水哈希链完整 · ${chain.entries} 条 · ${shortHash(chain.headHash, 8)}`;
      chainBadge.className = 'badge ok';
    } else {
      chainBadge.textContent = `流水链断裂于第 ${chain?.brokenSeq ?? '?'} 条`;
      chainBadge.className = 'badge fail';
    }
  }

  function renderZones(zones) {
    for (const zone of zones ?? []) {
      let ref = zoneRefs.get(zone.zoneId);
      if (!ref) {
        const count = el('div', { className: 'zone-count' });
        const barFill = el('span');
        const bar = el('div', { className: 'bar', children: [barFill] });
        const input = el('input', {
          attrs: { type: 'number', min: '0', step: '1', 'aria-label': `${zone.zoneId}分区当前人数` },
        });
        const syncButton = el('button', {
          text: '同步计数',
          events: {
            click: async () => {
              try {
                await api('/api/desk/occupancy', {
                  method: 'POST',
                  body: { zoneId: zone.zoneId, count: Number(input.value) },
                });
                notice('success', `${zone.zoneId} 分区实时人数已同步为 ${input.value}。`);
                await refreshState();
              } catch (error) {
                notice('error', error.message);
              }
            },
          },
        });
        const card = el('section', {
          className: 'zone-card',
          children: [
            el('div', { className: 'zone-head', children: [
              el('div', { children: [el('div', { className: 'zone-name', text: zone.zoneName }), el('div', { className: 'small muted', text: `邻近分区：${zone.adjacent.join('、')}` })] }),
              count,
            ] }),
            bar,
            el('div', { className: 'zone-actions', children: [input, syncButton] }),
          ],
        });
        ref = { card, count, barFill, input };
        zoneRefs.set(zone.zoneId, ref);
        zonesGrid.append(card);
      }
      ref.card.classList.toggle('full', zone.full);
      ref.count.textContent = `${zone.occupied} / ${zone.capacity} · 余位 ${zone.remaining}`;
      ref.barFill.style.width = `${Math.max(0, Math.min(100, (zone.occupied / Math.max(1, zone.capacity)) * 100))}%`;
      if (document.activeElement !== ref.input) ref.input.value = String(zone.occupied);
    }
  }

  function renderLedger(entries) {
    clearNode(ledgerBody);
    if (!entries || entries.length === 0) {
      ledgerBody.append(el('tr', { children: [el('td', { attrs: { colspan: '9' }, className: 'empty', text: '暂无入场流水' })] }));
      return;
    }
    for (const entry of [...entries].reverse()) {
      ledgerBody.append(el('tr', { children: [
        el('td', { className: 'mono', text: String(entry.seq) }),
        el('td', { className: 'mono', text: formatDateTime(entry.admittedAt) }),
        el('td', { className: 'mono', text: entry.ticketId }),
        el('td', { text: `${entry.zoneId} ${entry.zoneName ?? ''}` }),
        el('td', { className: 'mono', text: entry.sessionId }),
        el('td', { className: 'mono', text: entry.batchId }),
        el('td', { className: 'mono', text: `v${entry.packageRevision}` }),
        el('td', { className: 'mono', text: entry.operatorId }),
        el('td', { className: 'mono', text: shortHash(entry.entryHash, 12) }),
      ] }));
    }
  }

  async function refreshState() {
    try {
      const data = await api('/api/desk/state');
      if (disposed) return;
      renderLock(data.state);
      renderZones(data.state.zones);
      renderLedger(data.state.ledger.entries);
      renderChain(data.state.chain);
    } catch (error) {
      notice('error', `放行台状态刷新失败：${error.message}`);
    }
  }

  async function loadSamples() {
    try {
      const data = await api('/api/demo/samples');
      samples = data.samples ?? [];
      sampleSelect.append(el('option', { attrs: { value: '' }, text: '选择票包…' }));
      ticketUpdateSelect.append(el('option', { attrs: { value: '' }, text: '选择正常票号做改版…' }));
      for (let index = 0; index < samples.length; index += 1) {
        const sample = samples[index];
        sampleSelect.append(el('option', {
          attrs: { value: `sample:${index}` },
          text: `${sample.id}｜${sample.label}`,
        }));
        if (sample.kind === 'valid') {
          ticketUpdateSelect.append(el('option', {
            attrs: { value: sample.package.payload.ticketId },
            text: `${sample.package.payload.ticketId}｜${sample.label}`,
          }));
        }
      }
    } catch (error) {
      notice('error', `票包样本加载失败：${error.message}`);
    }
  }

  function currentPackage() {
    const value = sampleSelect.value;
    if (value.startsWith('sample:')) {
      const index = Number(value.slice('sample:'.length));
      const sample = samples[index];
      if (!sample) return null;
      return updatedPackages.get(sample.package.payload.ticketId) ?? sample.package;
    }
    if (value.startsWith('updated:')) {
      return updatedPackages.get(value.slice('updated:'.length)) ?? null;
    }
    if (rawInput.value.trim()) {
      try {
        return JSON.parse(rawInput.value);
      } catch {
        notice('error', '粘贴的票包不是合法 JSON。');
        return null;
      }
    }
    return null;
  }

  function renderAdmission(data) {
    const { verification, admission } = data;
    clearNode(admissionBox);
    if (admission.admitted) {
      const entry = admission.entry;
      admissionBox.append(
        el('div', { className: 'notice success', text: `放行成功：流水 #${entry.seq} 已追加并加入哈希链。` }),
        el('dl', { className: 'kv', children: [
          el('dt', { text: '规范结果' }), el('dd', { children: [el('span', { className: 'badge ok', text: admission.code })] }),
          el('dt', { text: '场次编号' }), el('dd', { className: 'mono', text: entry.sessionId }),
          el('dt', { text: '票包批次' }), el('dd', { className: 'mono', text: entry.batchId }),
          el('dt', { text: '分区' }), el('dd', { text: `${entry.zoneId} ${entry.zoneName}` }),
          el('dt', { text: '票包改版' }), el('dd', { className: 'mono', text: `revision v${entry.packageRevision}` }),
          el('dt', { text: '余位' }), el('dd', { text: `${admission.zone?.remaining ?? '-'} / ${admission.zone?.capacity ?? '-'}` }),
          el('dt', { text: '流水哈希' }), el('dd', { className: 'mono', text: entry.entryHash }),
        ] }),
      );
    } else {
      const children = [
        el('div', { className: 'notice error', text: `当场阻拦（${admission.code}）：${admission.safeMessage}` }),
        el('dl', { className: 'kv', children: [
          el('dt', { text: '核验码' }), el('dd', { className: 'mono', text: verification?.code ?? admission.code }),
          el('dt', { text: '票号' }), el('dd', { className: 'mono', text: admission.ticketId ?? verification?.ticketId ?? '-' }),
          el('dt', { text: '批次' }), el('dd', { className: 'mono', text: admission.batchId ?? verification?.batchId ?? '-' }),
        ] }),
      ];
      if (admission.zone) {
        children.push(el('p', { className: 'small muted', text: `目标分区：${admission.zone.zoneId}，已占 ${admission.zone.occupied}/${admission.zone.capacity}。` }));
      }
      if (Array.isArray(admission.adjacentWithSpace) && admission.adjacentWithSpace.length > 0) {
        children.push(el('div', { className: 'pill-list', children: admission.adjacentWithSpace.map((zone) =>
          el('span', { className: 'chip pass', text: `邻近有余位：${zone.zoneId} ${zone.zoneName}（余 ${zone.remaining}）` })) }));
      }
      admissionBox.append(...children);
    }
  }

  async function admitSelected() {
    const pkg = currentPackage();
    if (!pkg) {
      clearNode(admissionBox);
      admissionBox.append(el('div', { className: 'notice warn', text: '请先选择票包或粘贴有效 JSON。' }));
      return;
    }
    admitButton.disabled = true;
    admitButton.textContent = '核验放行中…';
    try {
      const data = await api('/api/desk/admit', {
        method: 'POST',
        body: { package: pkg, operatorId: 'DESK-LOCAL-01' },
      });
      renderAdmission(data);
      await refreshState();
    } catch (error) {
      clearNode(admissionBox);
      admissionBox.append(el('div', { className: 'notice error', text: `放行台请求失败：${error.message}` }));
    } finally {
      admitButton.disabled = false;
      admitButton.textContent = '核验并放行';
    }
  }

  async function publishPackageUpdate() {
    const ticketId = ticketUpdateSelect.value;
    if (!ticketId) {
      notice('warn', '请先选择一个正常票号。');
      return;
    }
    updateButton.disabled = true;
    try {
      const data = await api('/api/desk/package-update', { method: 'POST', body: { ticketId } });
      updatedPackages.set(ticketId, data.package);
      const option = el('option', {
        attrs: { value: `updated:${ticketId}` },
        text: `改版包 ${ticketId} v${data.revision}`,
      });
      sampleSelect.append(option);
      sampleSelect.value = `updated:${ticketId}`;
      notice('success', `票包已改版：${ticketId} 从 v${data.previousRevision} 升至 v${data.revision}，新流水将记录新 revision。`);
    } catch (error) {
      notice('error', `票包改版失败：${error.message}`);
    } finally {
      updateButton.disabled = false;
    }
  }

  lockButton.addEventListener('click', async () => {
    lockButton.disabled = true;
    try {
      const data = await api('/api/desk/lock', {
        method: 'POST',
        body: { locked: !lockedState, reason: !lockedState ? '消防紧急停检锁闭合' : '解除消防紧急停检锁' },
      });
      renderLock(data.state);
      renderZones(data.state.zones);
      renderChain(data.state.chain);
      notice(data.state.emergencyLocked ? 'error' : 'success',
        data.state.emergencyLocked ? '紧急停检锁已闭合，所有入口立即阻拦。' : '紧急停检锁已断开，恢复正常放行。');
    } catch (error) {
      notice('error', `停检锁操作失败：${error.message}`);
    } finally {
      lockButton.disabled = false;
    }
  });

  root.append(
    el('section', { className: 'card stack', children: [
      el('div', { className: 'section-title', children: [
        el('div', { children: [el('h2', { text: '入场放行台' }), el('p', { className: 'muted small', text: '消费核验通过的场次编号与票包批次；停检锁与分区容留优先于放行。' })] }),
        el('div', { className: 'row', children: [chainBadge, refreshButton] }),
      ] }),
      noticeBox,
      el('div', { className: 'row', children: [lockButton, lockStatus] }),
    ] }),
    el('section', { className: 'card stack', children: [
      el('h2', { text: '分区实时容留上限' }),
      zonesGrid,
    ] }),
    el('div', { className: 'grid grid-2', children: [
      el('section', { className: 'card stack', children: [
        el('h2', { text: '扫码消费' }),
        el('label', { className: 'field-label', text: '选择 36 份派生票包或改版包' }),
        sampleSelect,
        rawInput,
        el('div', { className: 'row', children: [admitButton] }),
        el('h3', { text: '票包改版' }),
        el('div', { className: 'row', children: [ticketUpdateSelect, updateButton] }),
      ] }),
      el('section', { className: 'card stack', children: [
        el('h2', { text: '放行决策' }),
        admissionBox,
      ] }),
    ] }),
    el('section', { className: 'card stack', children: [
      el('div', { className: 'section-title', children: [
        el('h2', { text: '单入口过往入场流水（哈希链封存）' }),
      ] }),
      el('div', { className: 'table-wrap', children: [
        el('table', { children: [
          el('thead', { children: [el('tr', { children: ['序号', '时间', '票号', '分区', '场次', '批次', '改版', '操作员', '条目哈希'].map((title) => el('th', { text: title })) })] }),
          ledgerBody,
        ] }),
      ] }),
    ] }),
  );

  loadSamples();
  refreshState();
  pollTimer = setInterval(() => {
    if (!disposed) refreshState();
  }, 5000);

  return () => {
    disposed = true;
    if (pollTimer) clearInterval(pollTimer);
  };
}
