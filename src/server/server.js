import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGateSystem } from '../core/system.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_DIR = resolve(__dirname, '../../public');
const MAX_BODY_BYTES = 512 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': [
    "default-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
  ].join('; '),
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(response, status, payload) {
  if (response.headersSent) return;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
  });
  response.end(JSON.stringify(payload));
}

function sendSafeError(response, error) {
  if (error instanceof HttpError) {
    sendJson(response, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  // 完整错误只进入本机服务端日志；观众端/运维 API 均不回传堆栈或源码路径。
  console.error('[gate-server] internal error:', error);
  sendJson(response, 500, { error: { code: 'E_INTERNAL', message: '本机核验服务暂时异常，请联系现场运维。' } });
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'E_BODY_TOO_LARGE', '票包请求体超过 512 KiB 限制');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'E_BAD_JSON', '请求体不是合法 JSON');
  }
}

function audienceVerification(result) {
  // 观众主屏投影只接收安全、必要的字段；失效批次明细仅出现在运维接口。
  return {
    valid: result.valid,
    code: result.code,
    message: result.safeMessage,
    checkedAt: result.checkedAt,
    ticketId: result.ticketId,
    zoneId: result.zoneId,
    zoneName: result.zoneName,
    sessionId: result.sessionId,
    sessionLabel: result.sessionLabel,
    revision: result.revision,
  };
}

async function serveStatic(pathname, response, method = 'GET') {
  let relativePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = normalize(join(PUBLIC_DIR, relativePath));
  if (!filePath.startsWith(PUBLIC_DIR + sep) && filePath !== PUBLIC_DIR) {
    throw new HttpError(403, 'E_PATH_FORBIDDEN', '非法静态资源路径');
  }

  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) {
    throw new HttpError(404, 'E_STATIC_NOT_FOUND', '静态资源不存在');
  }

  response.writeHead(200, {
    'content-type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
    ...SECURITY_HEADERS,
  });
  if (method === 'HEAD') {
    response.end();
    return;
  }
  const body = await readFile(filePath);
  response.end(body);
}

export function createServer(system = createGateSystem()) {
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (request.method === 'GET' && pathname === '/health') {
        sendJson(response, 200, { ok: true, service: 'offline-arena-gate', time: new Date().toISOString() });
        return;
      }

      if (pathname.startsWith('/api/')) {
        await handleApi(request, response, pathname, system);
        return;
      }

      if (request.method === 'GET' || request.method === 'HEAD') {
        await serveStatic(pathname, response, request.method);
        return;
      }

      throw new HttpError(405, 'E_METHOD_NOT_ALLOWED', '不支持该 HTTP 方法');
    } catch (error) {
      sendSafeError(response, error);
    }
  });

  return { server, system };
}

async function handleApi(request, response, pathname, system) {
  const method = request.method;

  if (method === 'GET' && pathname === '/api/meta') {
    sendJson(response, 200, { meta: system.getPublicMeta() });
    return;
  }

  if (method === 'GET' && pathname === '/api/demo/samples') {
    sendJson(response, 200, { samples: system.getDemoSamples() });
    return;
  }

  if (method === 'POST' && pathname === '/api/verify') {
    const body = await readJsonBody(request);
    const ticketPackage = body.package ?? body.ticketPackage;
    if (!ticketPackage || typeof ticketPackage !== 'object') {
      throw new HttpError(400, 'E_BAD_REQUEST', '缺少 package 票包对象');
    }
    const result = system.verify(ticketPackage);
    sendJson(response, 200, { result: audienceVerification(result) });
    return;
  }

  if (method === 'POST' && pathname === '/api/desk/admit') {
    const body = await readJsonBody(request);
    const ticketPackage = body.package ?? body.ticketPackage;
    if (!ticketPackage || typeof ticketPackage !== 'object') {
      throw new HttpError(400, 'E_BAD_REQUEST', '缺少 package 票包对象');
    }
    const { verification, admission } = system.admitPackage(ticketPackage, {
      operatorId: typeof body.operatorId === 'string' ? body.operatorId.slice(0, 64) : 'LOCAL_OPERATOR',
    });
    sendJson(response, 200, { verification, admission });
    return;
  }

  if (method === 'GET' && pathname === '/api/desk/state') {
    sendJson(response, 200, { state: system.desk.getState(), meta: system.getPublicMeta() });
    return;
  }

  if (method === 'POST' && pathname === '/api/desk/lock') {
    const body = await readJsonBody(request);
    const locked = body.locked === true;
    const reason = typeof body.reason === 'string' ? body.reason.slice(0, 120) : '消防紧急停检';
    const state = system.desk.setEmergencyLock(locked, reason);
    sendJson(response, 200, { state });
    return;
  }

  if (method === 'POST' && pathname === '/api/desk/occupancy') {
    const body = await readJsonBody(request);
    if (typeof body.zoneId !== 'string' || !Number.isInteger(body.count)) {
      throw new HttpError(400, 'E_BAD_REQUEST', '需要 zoneId 与整数 count');
    }
    const zone = system.desk.syncZoneOccupancy(body.zoneId, body.count);
    sendJson(response, 200, { zone });
    return;
  }

  if (method === 'POST' && pathname === '/api/desk/package-update') {
    const body = await readJsonBody(request);
    if (typeof body.ticketId !== 'string') {
      throw new HttpError(400, 'E_BAD_REQUEST', '需要 ticketId');
    }
    const update = system.updateTicketPackageRevision(body.ticketId);
    sendJson(response, 200, {
      ticketId: update.ticketId,
      previousRevision: update.previousRevision,
      revision: update.revision,
      package: update.package,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/ops/overview') {
    sendJson(response, 200, {
      meta: system.getPublicMeta(),
      revocation: system.bundle.revocation,
      counts: system.bundle.counts,
      ledger: system.desk.ledger.toJSON(),
      chain: system.desk.ledger.verifyChain(),
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/ops/batch-check') {
    const report = system.runBatchInspection();
    sendJson(response, 200, { report });
    return;
  }

  if (method === 'POST' && pathname === '/api/ops/revocation/add') {
    const body = await readJsonBody(request);
    if (!Array.isArray(body.batches)) {
      throw new HttpError(400, 'E_BAD_REQUEST', 'batches 必须是数组');
    }
    const batches = body.batches.slice(0, 50).map((batch) => ({
      batchId: String(batch.batchId).slice(0, 128),
      reason: String(batch.reason ?? 'OPERATOR_REVOKED').slice(0, 64),
    }));
    const revocation = system.updateRevocationBatches(batches);
    sendJson(response, 200, { revocation });
    return;
  }

  throw new HttpError(404, 'E_API_NOT_FOUND', '接口不存在');
}

const isMainModule = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST ?? '127.0.0.1';
  const system = createGateSystem();
  const { server } = createServer(system);
  server.listen(port, host, () => {
    console.log(`离线检票端已启动: http://${host}:${port}/`);
    console.log(`36份票包已在进程内存派生；作废清单 v${system.bundle.revocation.version}；私钥仅存于内存。`);
  });

  const shutdown = (signal) => {
    console.log(`收到 ${signal}，正在关闭本机检票服务…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
