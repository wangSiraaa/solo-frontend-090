# 体育馆演出离线检票端（fe-sec-090）

零第三方运行时依赖的本机离线检票与入场放行台。进程启动时在内存中动态生成
Ed25519 签名密钥对、签名版作废批次清单和恰好 **36 份分区票务包**；
私钥只存在于当前进程内存，不写入仓库、不落盘、不进入任何观众端响应。

## 能力对照

| 要求 | 实现位置 / 验证 |
| --- | --- |
| 36 份票包：24 正常、6 单字节篡改、6 作废批次 | `src/core/tickets.js`、`scripts/inspect.js`、`test/ticket-bundle.test.js` |
| 过闸瞬间按需单包 Ed25519 验签 + 最新作废清单 | `src/core/verify.js#verifyTicketPackage`、`src/core/system.js#GateSystem.verify` |
| 36 份批量核验 < 200ms，批验堆增 < 10MiB | `scripts/benchmark.js`、`test/performance.test.js`（本机实测约 7–9ms，堆增约 0–0.05MiB） |
| 观众主屏冷启动不加载运维组件 | `public/index.html` 只加载 `audience.js`；`audience.js` 点击路由后才 `import('./ops.js')` |
| 入口程序 ≤ 130KiB | `public/audience.js` 约 9.7KiB，连同静态依赖 `api.js` 约 12KiB；HTTP 测试强制断言 |
| 观众屏不暴露私钥、源码路径、堆栈 | `/api/verify` 使用 `audienceVerification` 投影；错误统一规范码；`test/http-frontend.test.js` 扫描响应 |
| 运维页明确列出失效批次号与规范拒绝码 | `public/ops.js` + `/api/ops/overview`、`/api/ops/batch-check` |
| 票包更新记录新流水 | `GateSystem.updateTicketPackageRevision`、`AdmissionDesk.admit` |
| 消费旧态滞后时按最新清单重验 | `GateSystem.admitWithAttestation` 校验清单版本/票包哈希，滞后即重新验签 |
| 消防紧急停检锁阻断 | `AdmissionDesk.setEmergencyLock`、`POST /api/desk/lock` |
| 分区容量触顶挡回，邻近有余位分区放行 | `ZONES.adjacent`、`AdmissionDesk.getZoneState`、`E_ZONE_CAPACITY_FULL` |
| 过往流水封存、禁止变动 | `src/core/ledger.js`：仅 append、条目 `Object.freeze`、SHA-256 哈希链 |
| 四项放行测试且旧流水一字不动 | `test/admission-flow.test.js` 的 5 个顺序子测试 |

## 快速运行

要求 Node.js >= 20（使用内置 `node:crypto`、`node:test`、全局 `fetch`）。

```bash
npm start
# 打开 http://127.0.0.1:4173/
```

默认只监听 `127.0.0.1`，可用 `PORT=其他端口 HOST=127.0.0.1 npm start` 覆盖。

- `/`：观众可见主屏与扫码模拟（绿/红大屏、规范码、安全文案）。
- 顶部“入场放行台”：分区容留、停检锁、票包改版、放行决策、流水表。
- 顶部“运维排查”：点击后才动态加载 `public/ops.js`，展示 6 个失效批次号、
  36 行逐包结果、拒绝码字典、清单更新和哈希链状态。

## 一键实检

```bash
npm run check
```

该命令依次执行：

```bash
npm test          # node --expose-gc --test test/，16 个测试
npm run bench     # 36 份批量核验耗时/堆红线
npm run inspect   # 打印 36 份票包三向实检明细并在不匹配时退出非零
```

也可以单独运行：

```bash
npm run inspect   # 三向实检报告
npm run bench     # 性能与堆内存基线
npm test          # 全部自动化验收
```

最近一次本机 `npm test` 结果：**16 pass / 0 fail**；`npm run bench`：
36 包约 **6.8–9.1ms**，堆增量约 **0.00–0.05MiB**，均远低于红线。

## 36 份样本构成

六个分区 `A–F` 构成环形相邻关系（如 A 邻 B/F，B 邻 A/C）。每个分区派生 6 份：

1. 4 份正常有效票：`T-<ZONE>-V01..V04`，批次 `BATCH-<ZONE>-MAIN-20261211`；
2. 1 份单字节篡改样本：先签发 `T-<ZONE>-TAMPER-01`，再在 canonical 正文中
   翻转座位号最后一个 ASCII 字节（`001` → `002`），保留原签名；
3. 1 份作废批次票：`T-<ZONE>-R01`，批次 `BATCH-<ZONE>-VOID-20261211`
   已写入进程启动时签名的作废清单 v1。

因此基线分布固定为 `OK=24 / E_SIGNATURE_INVALID=6 / E_REVOKED_BATCH=6`。

## 核验策略取舍

- **未采用**“启动时整批预验签并把放行结论常驻快照”作为扫码主路径：
  它虽然单扫最快，但作废清单一旦更新，旧快照可能让已作废批次继续放行，
  且更新时需要整批重验。
- **采用**“扫码过闸瞬间单包 Ed25519 验签 + 立即读取进程内最新签名作废清单”：
  作废生效最及时、常驻状态最少；36 包批验仅数毫秒，高频并发下每次验签开销
  也处于毫秒级，不会造成大屏掉帧。
- `verifyBatch` / 运维页批量巡检仍保留，用于起盘基线、联演三向实检和性能红线；
  它的结果不会被当作后续扫码的放行凭证。
- 旧核验凭证 `attestation` 绑定票包哈希与作废清单版本；版本滞后或票包改版时，
  放行台丢弃旧结论并重新执行最新核验（见测试 2）。

## HTTP API（本机）

所有 API 均返回 JSON，且响应带 `X-Content-Type-Options: nosniff`、
`X-Frame-Options: DENY` 和严格 CSP。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查 |
| GET | `/api/meta` | 算法、公钥指纹、清单版本、分区元数据 |
| GET | `/api/demo/samples` | 36 份进程派生票包与样本标签 |
| POST | `/api/verify` | 观众主屏使用；返回安全投影，不含批次诊断/运维说明 |
| POST | `/api/desk/admit` | 验签 + 停检锁 + 容留 + 防重 + 追加流水 |
| GET | `/api/desk/state` | 停检锁、分区人数/上限、完整流水与链校验 |
| POST | `/api/desk/lock` | `{locked:true/false,reason}` |
| POST | `/api/desk/occupancy` | 同步闸机分区计数 `{zoneId,count}` |
| POST | `/api/desk/package-update` | 同一票号生成 revision+1 的新签名包 |
| GET | `/api/ops/overview` | 运维总览：作废清单、计数、流水、链状态 |
| POST | `/api/ops/batch-check` | 36 份逐包三向报告 |
| POST | `/api/ops/revocation/add` | 追加失效批次并签发清单新版本 |

示例：

```bash
curl -s http://127.0.0.1:4173/api/demo/samples | jq '.samples[4].package'
curl -s -X POST http://127.0.0.1:4173/api/verify \
  -H 'content-type: application/json' \
  --data @<(jq -c '{package: .samples[4].package}' <(curl -s http://127.0.0.1:4173/api/demo/samples))
```

## 规范拒绝码

观众端只展示安全文案与码；运维页有完整字典和批次号：

- `OK`：通过；
- `E_SIGNATURE_INVALID`：签名不匹配，正文遭篡改；
- `E_REVOKED_BATCH`：命中最新作废批次（运维页列出 `batchId/reason/revokedAt`）；
- `E_PACKAGE_MALFORMED`：票包结构或 JSON 非法；
- `E_REVOCATION_LIST_INVALID`：作废清单签名/结构失败；
- `E_TICKET_NOT_VALID_YET` / `E_TICKET_EXPIRED`：时效异常；
- `E_ZONE_UNKNOWN`：未知分区；
- `E_TICKET_REPLAYED`：同票号重复消费；
- `E_EMERGENCY_STOP`：消防紧急停检锁闭合；
- `E_ZONE_CAPACITY_FULL`：分区人数触顶，响应附带仍有余位的相邻分区。

服务端内部异常只写入本机服务日志，对外统一为 `E_INTERNAL`，不回传
`error.stack`、文件路径或源码目录。

## 不可变流水

每条成功放行记录包含：

```text
seq, gateId, result, ticketId, sessionId, zoneId, zoneName,
batchId, packageRevision, operatorId, admittedAt, prevHash, entryHash
```

`entryHash = SHA-256(canonicalJSON(本条除 entryHash 外字段 + prevHash))`。
条目对象被 `Object.freeze`，`EntryLedger` 不提供 update/delete；
测试会直接尝试修改历史条目并断言抛出 `TypeError`，同时重算哈希链。

## 仓库安全边界

- 不包含任何 `.pem/.key/.p12/.pfx` 文件，也没有私钥常量；
- `.gitignore` 排除 `node_modules/`、`runtime/`、`data/`、`*.pem`、`*.key` 等；
- `test/repository-security.test.js` 递归扫描文本文件中的 PEM 私钥标记和密钥产物；
- 前端无第三方依赖、无内联脚本、无 `innerHTML` 插入服务端/扫码数据，
  动态内容一律通过 `textContent` 或 DOM 节点构造。

## 目录

```text
public/                 观众主屏、放行台、运维懒加载组件与样式
src/core/               canonical JSON、Ed25519、票包派生、验签、作废、流水、放行台、总装
src/server/server.js   零依赖 HTTP 服务、静态资源与 JSON API
scripts/inspect.js      36 份三向实检 CLI
scripts/benchmark.js    200ms / 10MiB 红线基准
test/                   node:test 验收（票包、四项放行、性能、HTTP/前端隔离、仓库安全）
```
