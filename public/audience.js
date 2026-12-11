import { api, createElement as el, clearNode } from './api.js';

const view = document.getElementById('view');
const navButtons = [...document.querySelectorAll('.nav-btn[data-route]')];
const headerStatus = document.getElementById('systemStatus');

let cleanupCurrent = null;
let samples = [];

function setActiveRoute(route) {
  for (const button of navButtons) {
    button.classList.toggle('active', button.dataset.route === route);
  }
}

function renderRouteError(root, error) {
  clearNode(root);
  root.append(el('section', {
    className: 'card notice error',
    text: `页面模块加载失败：${error?.message ?? '未知错误'}。请刷新页面或联系现场运维。`,
  }));
}

async function navigate(route) {
  if (cleanupCurrent) {
    try { cleanupCurrent(); } catch { /* 清理失败不影响路由切换 */ }
    cleanupCurrent = null;
  }
  clearNode(view);
  setActiveRoute(route);
  try {
    if (route === 'screen') {
      cleanupCurrent = mountAudienceScreen(view);
    } else if (route === 'desk') {
      // 入场放行台同样按需加载，不进入观众主屏冷启动关键路径。
      const module = await import('./desk.js');
      cleanupCurrent = module.mountDesk(view, { api, el, clearNode });
    } else if (route === 'ops') {
      // 运维排查组件只有点击运维入口后才下载、解析和执行。
      const module = await import('./ops.js');
      cleanupCurrent = module.mountOps(view, { api, el, clearNode });
    }
  } catch (error) {
    renderRouteError(view, error);
  }
}

navButtons.forEach((button) => {
  button.addEventListener('click', () => navigate(button.dataset.route));
});

function updateHeaderMeta(meta) {
  if (!headerStatus) return;
  headerStatus.textContent = `本机离线链路在线 · Ed25519 · 作废清单 v${meta.revocationVersion} · ${meta.sampleTotal} 份票包已派生`;
}

function mountAudienceScreen(root) {
  const stage = el('section', { className: 'gate-stage idle' });
  const resultMeta = el('div', { className: 'gate-meta' });

  function renderIdle() {
    stage.className = 'gate-stage idle';
    clearNode(stage);
    stage.append(
      el('div', { className: 'scan-line' }),
      el('div', { className: 'gate-icon', text: '扫' }),
      el('h2', { className: 'gate-title', text: '请出示票务包' }),
      el('p', {
        className: 'gate-message',
        text: '扫码瞬间在本机完成 Ed25519 签名核验，并立即比对最新作废批次清单；篡改与作废票包将当场拒入。',
      }),
      resultMeta,
    );
    resultMeta.append(
      el('span', { className: 'chip', text: '离线验签' }),
      el('span', { className: 'chip', text: '最新作废清单' }),
      el('span', { className: 'chip', text: '不显示堆栈与源码路径' }),
    );
  }

  function renderChecking() {
    stage.className = 'gate-stage idle';
    clearNode(stage);
    stage.append(
      el('div', { className: 'gate-icon', children: [el('span', { className: 'spinner' })] }),
      el('h2', { className: 'gate-title', text: '正在核验' }),
      el('p', { className: 'gate-message', text: '正在校验票包签名与作废批次…' }),
      resultMeta,
    );
    clearNode(resultMeta);
  }

  function renderResult(result) {
    stage.className = `gate-stage ${result.valid ? 'pass' : 'deny'}`;
    clearNode(stage);
    clearNode(resultMeta);
    stage.append(
      el('div', { className: 'gate-icon', text: result.valid ? '✓' : '✕' }),
      el('h2', { className: 'gate-title', text: result.valid ? '核验通过' : '当场拒入' }),
      el('p', { className: 'gate-message', text: result.message ?? '未取得核验结论，请联系现场工作人员。' }),
      resultMeta,
    );
    if (result.zoneName) {
      resultMeta.append(el('span', { className: 'chip', text: `分区：${result.zoneName}` }));
    }
    if (result.sessionLabel) {
      resultMeta.append(el('span', { className: 'chip', text: `场次：${result.sessionLabel}` }));
    }
    if (result.code) {
      resultMeta.append(el('span', {
        className: `chip code ${result.valid ? 'pass' : 'deny'}`,
        text: `规范码 ${result.code}`,
      }));
    }
  }

  function renderLocalError(message) {
    renderResult({ valid: false, code: 'E_PACKAGE_MALFORMED', message });
  }

  renderIdle();

  const sampleSelect = el('select', {
    attrs: { 'aria-label': '选择模拟票包' },
    children: [el('option', { attrs: { value: '' }, text: '选择进程派生的 36 份票包之一…' })],
  });
  const rawInput = el('textarea', {
    attrs: { 'aria-label': '粘贴票包 JSON', placeholder: '也可粘贴完整票包 JSON：{"format":"OFFLINE-ARENA-TICKET/1", ...}' },
  });

  async function scanPackage(pkg) {
    if (!pkg || typeof pkg !== 'object') {
      renderLocalError('未读取到有效票包，请重新扫码或粘贴 JSON。');
      return;
    }
    renderChecking();
    try {
      const data = await api('/api/verify', { method: 'POST', body: { package: pkg } });
      renderResult(data.result);
    } catch (error) {
      renderResult({
        valid: false,
        code: 'E_GATE_LINK',
        message: error?.message ?? '本机核验服务暂时不可用，请联系现场工作人员。',
      });
    }
  }

  function selectedPackage() {
    const index = Number(sampleSelect.value);
    return Number.isInteger(index) && samples[index] ? samples[index].package : null;
  }

  const scanSelectedButton = el('button', {
    className: 'primary',
    text: '模拟扫码核验',
    events: { click: () => scanPackage(selectedPackage()) },
  });
  const scanRawButton = el('button', {
    text: '核验粘贴票包',
    events: {
      click: () => {
        try {
          scanPackage(JSON.parse(rawInput.value));
        } catch {
          renderLocalError('粘贴内容不是合法 JSON，请检查票包文本。');
        }
      },
    },
  });

  const quickValid = el('button', {
    className: 'success',
    text: '邻区正常票',
    events: {
      click: () => {
        const sample = samples.find((item) => item.kind === 'valid' && item.zoneId === 'B')
          ?? samples.find((item) => item.kind === 'valid');
        if (sample) scanPackage(sample.package);
        else renderLocalError('票包样本尚未加载。');
      },
    },
  });
  const quickTamper = el('button', {
    className: 'danger',
    text: '单字节篡改票',
    events: {
      click: () => {
        const sample = samples.find((item) => item.kind === 'tampered');
        if (sample) scanPackage(sample.package);
        else renderLocalError('篡改样本尚未加载。');
      },
    },
  });
  const quickRevoked = el('button', {
    className: 'danger',
    text: '作废批次票',
    events: {
      click: () => {
        const sample = samples.find((item) => item.kind === 'revoked');
        if (sample) scanPackage(sample.package);
        else renderLocalError('作废样本尚未加载。');
      },
    },
  });

  const controls = el('section', {
    className: 'card grid stack',
    children: [
      el('div', { className: 'section-title', children: [el('h2', { text: '扫码模拟与三向抽检' })] }),
      el('div', { className: 'grid grid-3', children: [quickValid, quickTamper, quickRevoked] }),
      el('label', { className: 'field-label', text: '进程起盘动态派生的 36 份票包（服务端验签，前端不持有私钥）' }),
      sampleSelect,
      el('div', { className: 'row', children: [scanSelectedButton, scanRawButton] }),
      el('label', { className: 'field-label', text: '原始票包 JSON（可选）' }),
      rawInput,
    ],
  });

  const strategy = el('section', {
    className: 'card',
    children: [
      el('h2', { text: '离线核验取舍' }),
      el('div', { className: 'grid grid-2', children: [
        el('div', { className: 'notice info', text: '本端采用“过闸瞬间按需单包 Ed25519 验签 + 即时比对最新作废清单”：内存占用低、作废生效最及时；36 份批量巡检与性能红线由 `npm run bench` 实测。' }),
        el('div', { className: 'notice warn', text: '启动时的整批预验签只作为基线巡检，不把旧放行结论常驻为扫码决策；作废清单更新后，下一次扫码立即使用新版本。' }),
      ] }),
    ],
  });

  root.append(stage, controls, strategy);

  let disposed = false;
  async function loadInitialData() {
    try {
      const [metaData, sampleData] = await Promise.all([
        api('/api/meta'),
        api('/api/demo/samples'),
      ]);
      if (disposed) return;
      updateHeaderMeta(metaData.meta);
      samples = sampleData.samples ?? [];
      for (let index = 0; index < samples.length; index += 1) {
        const sample = samples[index];
        sampleSelect.append(el('option', {
          attrs: { value: String(index) },
          text: `${sample.id}｜${sample.label}`,
        }));
      }
    } catch (error) {
      if (!disposed && headerStatus) {
        headerStatus.textContent = '本机离线核验服务连接异常，请联系现场工作人员';
      }
      renderLocalError(error?.message ?? '无法加载本机票包样本。');
    }
  }

  const pollTimer = setInterval(async () => {
    try {
      const data = await api('/api/meta');
      if (!disposed) updateHeaderMeta(data.meta);
    } catch {
      if (!disposed && headerStatus) headerStatus.textContent = '本机离线核验服务连接异常，请联系现场工作人员';
    }
  }, 3000);

  loadInitialData();

  return () => {
    disposed = true;
    clearInterval(pollTimer);
  };
}

navigate('screen');
