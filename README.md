# InkPrep（仓库：nibprep）

面向 **2025 年大学英语四级（CET-4）** 的平板宣纸手写真卷与 AI 私人教师系统：在平板或浏览器上按纸面布局练习、手写作答、查词复盘，提供听力练习、写作/翻译练习、双卡整卷模考与听力听校工作台。

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="./docs/assets/preview-ai-tutor.png" alt="InkPrep AI 老师与学习工作区" width="100%" />
      <br />
      <sub>AI 老师与声明式学习工作区</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="./docs/assets/preview-home.png" alt="InkPrep 2025 四级真卷书架" width="100%" />
      <br />
      <sub>2025 四级真卷书架（按套卷 / 按题型专练）</sub>
    </td>
  </tr>
</table>

### 核心特性

- **平板宣纸手写与单输入仲裁**：针对触控与手写笔混用场景区分书写、滚动与点词查词，提供暖白/暗纸双主题与 IndexedDB 离线笔迹持久化。
- **防泄题护栏与跨设备考场锁**：未解锁题目由服务端拦截答案与可反推提示；整卷模考采用服务端时钟与全账号跨设备考场锁，交卷冻结为只读复盘快照。
- **AI Tutor Harness 与声明式 Generative UI**：渐进加载专项教学 Skills，模型只能调用已注册动作与白名单交互组件编译学习工作区，禁止执行生成代码。
- **PostgreSQL 18 工程治理与隐私显式同意**：业务真源使用 PG 18（多角色权限隔离 + 编号迁移 + 快照/演练/恢复工具链）；照片、文件与原始笔迹离端前须显式确认同意范围与目的地。

## 当前范围与运行约束

- 业务真源为 **PostgreSQL 18**（`postgres:18-alpine`），通过 `pg` 参数化 SQL 与编号迁移访问；SQLite 只用于离线只读快照导入/回滚工具，**不是运行时数据库**。
- 当前开发范围为 2025 年 CET-4 六套试卷；六级/考研保留既有代码、冻结回归与预留位置，不新增内容。
- 仓库不包含真实原卷、音轨、逐字转录、私有验收记录、用户数据库或任何密钥；克隆后不会自动获得已审核/可正式模考的真题状态。
- 外部模型/付费调用默认关闭：应用入口强制清空 `LLM_API_KEY`，未配置密钥或无模型时只走确定性审校规则回退并标注 `fallback_unverified`，不代表真实模型已验证。
- **可选：OpenCode Go 文本对话**。仅在服务端设置 `INKPREP_AI_PROVIDER=opencode-go` 和 `OPENCODE_API_KEY`，重启 API。`INKPREP_AI_MODEL` 默认 `deepseek-v4.1-flash`；`INKPREP_AI_DISABLED=1` 强制关闭。`/api/health` 的 `tutor` 表示对话配置，不代表已鉴权成功；`llm` 仍指旧审校接口。启用后提问、相关对话和学习上下文会发往外部，消耗账户额度。请先核对 [Go 适用场景及区域设置](https://opencode.ai/docs/go/)，本应用如实标识为 InkPrep，不模拟编程客户端。

个人验收时在 **API 服务端** 设置 `INKPREP_TUTOR_UNMETERED=1`，新对话轮次不限制累计输出、工具调用次数和步数。仍记录用量，并保留重复工具循环检测、超时、主动停止和模考锁。供应商限制不变；请勿对公开服务开启。

## 环境要求

- **Node.js**：建议 Node.js 22+（当前验证环境 Node.js v25.8.2）；离线 SQLite 快照/恢复工具仍使用内置 `node:sqlite`。
- **pnpm**：pnpm 10（与 `pnpm-lock.yaml` lockfileVersion 9 配套）。
- **PostgreSQL 18**：开发/测试/生产各自独立数据库与角色，连接串通过 `DATABASE_URL`/`TEST_DATABASE_URL`/`MIGRATOR_DATABASE_URL` 注入；无需也不应在本地启动 SQLite 业务库。
- **私有对象存储**：RustFS（S3 兼容）私有桶，各环境独立桶；未配置时私有上传返回 503，官方整轨仍可走本地只读兜底。
- **浏览器/媒体工具**：Playwright E2E 使用本机 Chrome（`channel: 'chrome'`）；真实 M4A/MP3 在 macOS 用 `afconvert`/`afinfo`，非 macOS 用 `ffmpeg`/`ffprobe`。

## 快速开始（开发）

```bash
git clone https://github.com/hjx2289206/nibprep.git
cd nibprep

pnpm install --frozen-lockfile
cp .env.example .env      # 按需修改；.env 已被忽略，不要提交

# 1) 准备 PostgreSQL 18 的 dev/test 数据库与账号（见 deploy/sql/roles.sql）
# 2) 用 migrator 账号执行编号迁移（同时预建 demo/demo_ai/demo_ops 命名空间）
MIGRATOR_DATABASE_URL='postgresql://inkprep_dev_migrator:...@127.0.0.1:5432/inkprep_dev' \
  pnpm exec tsx server/scripts/migrate-database.ts
# 3) 按 deploy/sql/grants.sql 授予 app 角色 DML、ro 角色只读权限
# 4) 启动 API + 前端
pnpm run dev
```

开发默认地址：前端 `http://127.0.0.1:5173`，后端 `http://127.0.0.1:3001`（健康检查 `GET /api/health`）。仅本机使用时保持 `HOST=127.0.0.1`；不要把开发服务直接暴露公网。`server/index.ts` 与 `server/worker.ts` 通过 `dotenv/config` 加载 `.env`；离线脚本、迁移 CLI 和测试请在 shell/CI 中显式导出相应变量，不要依赖脚本隐式读取密钥。

首次启动行为：

- **开发/测试**：非 `production` 且 `DATABASE_AUTO_MIGRATE !== '0'` 时允许打开数据库并自动建表迁移；当 `papers` 为空且清单存在时，会自动导入 `data/manifest/InkPrep-2025-transcription-manifest.json` 并尝试准备首套（受本地素材限制）。
- **生产**：默认不自动迁移、不自动导入清单。生产启动通过 `openRuntimeDatabase()` 使用受限运行账号，执行非 DDL 的 `assertSchemaReady` / `assertRuntimeDatabaseRole` 校验，缺失迁移或误用 migrator/superuser 账号直接失败退出。部署模板见 `deploy/`。

常用脚本（完整列表见 `package.json`）：

```bash
pnpm run dev                              # API + Vite
pnpm run start                            # 仅 API（tsx server/index.ts）
pnpm run worker                           # 后台 worker（tsx server/worker.ts）
pnpm run typecheck                        # 前后端 TypeScript 类型检查
pnpm run build                            # 类型检查 + 构建前端到 dist/web
pnpm run import:manifest                  # 向目标 PG 导入 2025 清单
pnpm run prepare:cet4-2025-12-1           # 准备首套（需显式本地素材）
pnpm run tracker:stats                    # 读取验收表与 PG 的统计
pnpm run corpus:verify / corpus:import    # 真卷语料校验/导入（明确指定源路径）
pnpm run db:snapshot / db:import / db:drill / db:recover  # 离线 SQLite 快照迁移/演练/恢复
```

## 学习记录与 AI 教学

- 已配对设备默认同步学习行为摘要，包括选项变化、有效思考时长、提示级别、复听次数以及查词词元和时机。记录不需要开启模型。在「AI 记忆与学习画像」可查看、暂停和清空新增行为记录；暂停不会影响正常作答保存。
- 作文照片、文件和原始笔迹不属于行为摘要，离开设备前仍需单独同意。反复听、反复查词是行为记录，不等于系统已确认你没掌握。
- 「AI 老师」中的学习工作区可继续练习。还原内容版本不回滚作答历史；辅助训练不计入模考成绩。考试期间，同账号其他设备也无法使用 AI 教学和工作区。
- 运行 API 或 Worker 时保留项目根目录 `skills/` 下的教学策略和权限清单。模型只能使用已注册的页面动作和教学组件，不能执行生成的程序。

## 首次配对与认证

- 首次使用新设备需用服务端的一次性配对码 `INKPREP_PAIRING_CODE` 完成配对；生产必须设置非空配对码与 `INKPREP_COOKIE_SECURE=1`。不存在匿名 `personal_auto`，也不会因同在局域网自动授予管理员。
- 配对/会话接口：
  - `GET /api/auth/status`（公开，查看是否需要配对）
  - `POST /api/auth/pair`，JSON `{ code, deviceLabel?, platform? }`，成功后下发 HttpOnly 会话 Cookie
  - `POST /api/auth/logout`、`GET /api/auth/devices`、`POST /api/auth/devices/:deviceId/revoke` 管理已配对设备
- 运行期由父级提供 `currentUserId()` 身份；所有业务 API 除 `/api/health` 与配对公开路径外都需要有效设备会话。
- 测试环境（`NODE_ENV=test` 且 `db.isTest === true`，且 `INKPREP_TEST_PAIRING !== '1'`）有测试绕过；生产绝不可启用测试绕过或使用测试库。

## 测试与隔离

```bash
pnpm test             # Vitest 单次运行（tests/**/*.test.ts）
pnpm run test:watch   # Vitest 监听模式
pnpm run test:e2e     # Playwright（tests/e2e）
```

- **真实 PG，不使用 SQLite 运行时**：测试必须提供 `TEST_DATABASE_URL`（例如 `TEST_DATABASE_URL='postgresql://..._test' pnpm test`），其数据库名必须以 `_test` 结尾；`createTestDb()` 会拒绝其他库名并在实际连接后再次核对 `current_database()`，为每个测试创建独立随机 schema（core/ai/ops），完成后关闭连接池并 `DROP SCHEMA ... CASCADE`。测试不得读取正式库凭据或正式环境变量。
- **每文件/每用例隔离**：`tests/e2e/server.ts` 与测试 helpers 使用 `createTestDb()` 启动独立测试 API；E2E 后端监听 `127.0.0.1:3196`，前端监听 `127.0.0.1:5296`（`reuseExistingServer: false`），不会触碰正式数据库或已有端口。
- **测试时钟**：E2E 以 `NODE_ENV=test`、`ENABLE_TEST_CLOCK=true` 运行；不要在正常服务中启用测试时钟。
- **私有素材缺失**：克隆仓库不含 `data/sources/` 与 `tests/acceptance-tracker.json`，依赖真实素材/验收表的用例（如 `tests/real-audio.test.ts`、部分官方卷 E2E/统计）在纯克隆环境不会凭空通过；不要伪造素材、删校验或改审核状态来通过测试。
- **浏览器数据**：笔迹、未同步答卷等还保存在浏览器 IndexedDB（`inkprep_local_v1`）、localStorage/sessionStorage；测试使用新的浏览器上下文，不清理用户正在使用的数据。

## 数据迁移、只读快照、演练与回滚

这些离线工具才使用 `node:sqlite`；业务运行时始终是 PostgreSQL 18。**所有 SQLite 工具都必须显式传入源/快照/输出路径，禁止默认读取正式库路径。**

1. **只读快照**（不修改源库，`VACUUM INTO` 后设为只读并校验 `integrity_check` 与源前后哈希）：
   ```bash
   pnpm run db:snapshot -- --source <explicit-source.sqlite> --out <new-sealed-snapshot.sqlite>
   ```
2. **导入 PostgreSQL 并逐表核验**（行数、列集合、规范化内容 checksum）：
   ```bash
   MIGRATOR_DATABASE_URL='postgresql://..._migrator:...@.../<db>' \
     pnpm run db:import -- --snapshot <sealed-snapshot.sqlite> [--verify-only]
   ```
   可用 `--database-url <migrator/import-url>`；脚本不会回落到运行期 `DATABASE_URL`。导入后校验失败会以非 0 退出。
3. **隔离演练（默认两轮）**：
   ```bash
   TEST_DATABASE_URL='postgresql://..._test' \
     pnpm run db:drill -- --source <explicit-source.sqlite> --runs 2
   # 或 --snapshot <sealed-snapshot.sqlite>
   ```
   演练在 `TEST_DATABASE_URL` 的独立测试 schema 中导入、逐表核验，并验证嵌套事务 savepoint 回滚、根事务回滚、提交读回与清理；不会触碰正式库，也不会修改快照。
4. **安全恢复/导出 PostgreSQL → 新 SQLite**：
   ```bash
   pnpm run db:recover -- \
     --snapshot <sealed-snapshot.sqlite> \
     --out <new-recovered.sqlite> \
     --database-url 'postgresql://..._ro:...@.../<db>'
   ```
   输出路径不得已经存在、不得等于源快照；恢复时使用 PG 当前数据写入新 SQLite 并执行外键检查与逐表核验。绝不直接覆盖原快照或静默删除历史数据。

**回滚口径**：

- 初次切换前，保留原 SQLite 主文件与 WAL/SHM 的停写快照；未产生 PG 新写入时可放弃 PG 回退旧库。
- 切换后一旦 PostgreSQL 已产生新写入，**绝不直接切回旧 SQLite 造成丢数据**；优先回滚应用版本 + 补偿 SQL，或通过 `db:recover` 从 PG 导出一致的新 SQLite 再验证切换。
- 每次正式迁移前至少两次隔离演练并逐表核验；任何差异未解释不放量。迁移、运行与只读账号分离，`MIGRATOR_DATABASE_URL` 仅用于迁移/导入，不传给 API/Worker。
- 迁移器会同时预建并迁移 `demo`/`demo_ai`/`demo_ops` 隔离命名空间；生产运行账号无 `CREATE SCHEMA`，`demoStore()` 不会懒创建 schema。

## 私有存储与素材边界

- **私有桶**：官方原卷/整轨、用户上传照片/文档/手写快照均存私有 RustFS 桶（各环境独立桶），禁止匿名公网读。PG 元数据表为 `core.media_assets`，scope 包括 `official_audio`/`official_pdf` 与私有 `private_upload`/`ink_snapshot`/`ai_attachment`。
- **官方整轨迁移与回退**（整轨读取/裁剪由 app 注册的 `/api/official/audio/:paperId` 提供）：
  ```bash
  pnpm exec tsx server/scripts/sync-local-sources-to-rustfs.ts \
    --paper CET4-2025-12-1 --source-dir <explicit-local-source-dir>
  ```
  脚本校验本地文件 sha256 与已记录 `full_audio_json.sourceHash` 一致（不一致拒绝）、分片/整轨上传到 `official/{exam}/{paperId}/audio/{sha256}.{ext}`、下载复核哈希并登记 `media_assets`；播放时优先私有 Range 读取 RustFS，失败回退只读本地冷备（`OFFICIAL_SOURCES_DIR`，默认 `data/sources`）。整轨接口保留 ETag/If-None-Match/Range/`?v=` 校验语义。
- **私人附件与显式同意**：
  - `POST /api/media/attachments`（JSON base64，大小受 `ASSET_MAX_UPLOAD_BYTES` 限制）必须带 `consent: { confirmed: true, destination: 'local_server'|'external_cloud', purpose, contentScopes[] }`；缺少或 `confirmed !== true` 直接 403 `PRIVACY_CONSENT_REQUIRED`，不写 PG/RustFS、不重试、不触发 OCR/向量化。
  - `GET /api/media/assets/:assetId`、`GET /api/media/audio/:assetId`（Range/HEAD/ETag）、`GET /api/media/attachments`、`DELETE /api/media/assets/:assetId`；私有资产按 owner 隔离，跨用户/不存在统一 404，不泄露存在性。
  - 删除先标记 PG `deleted` 屏蔽访问，再写入 `ops.ai_jobs`（`asset_object_delete`）异步清理对象；执行 `pnpm exec tsx server/scripts/process-asset-cleanup.ts` 或由 `pnpm run worker` 的 maintenance 队列消费。私有域内按 owner+scope+sha256 去重，绝不跨用户共享私有对象。
  - Vision 隐私与本地视觉入口：`assertVisionProcessingAllowed()` 再次校验 owner、私有 scope、图片/PDF、同意目的地与内容范围；`POST /api/media/vision/process` 每次请求必须带独立 `consent`（缺失/未确认 403 `PRIVACY_CONSENT_REQUIRED`，本次范围超出上传已存同意返回 403 `CONSENT_SCOPE_MISMATCH`，允许在本次明确同意下把目的地从 `local_server` 升级为 `external_cloud` 并写审计）。处理顺序为 owner/撤销与资产状态 → 模考全账号锁（423 `EXAM_IN_PROGRESS_LOCKED`）→ 同意范围与边界 → 本地模型配置；禁用、未配置或模型未驻留/未白名单，以及选择 `external_cloud` 时返回 200 `manual_text_only` 且 `modelCalled:false`，绝不调用模型；只有已驻留且白名单的本地模型且经 `modelTransport` 时才调用，返回 `requiresUserReview:true` 的待核对草稿与可选批注（`applied:false`），不写 `ink_strokes`、答题或审核状态；模型返回后再次复核考场锁、资产删除/撤销与同意，变化即丢弃。超时或模型失败返回 200 `degraded` 并保留手动文本路径。当前视觉链路仅通过注入 fake transport 做接口单测，**未连接/未验证真实驻留视觉模型，未处理生产数据**，不得标记为视觉/OCR 验收已实测。
- **部署入口**：`deploy/README.md`、`deploy/env/{prod,migrator,dev}.env.example`、`deploy/sql/roles.sql`、`deploy/sql/grants.sql`、`deploy/docker-compose.prod.yml`、`deploy/docker-compose.dev.yml`、`deploy/nginx/inkprep.{prod,dev}.conf`。它们只是模板，未自动部署；生产运行时无 `MIGRATOR_DATABASE_URL`、`DATABASE_AUTO_MIGRATE=0`，API 绑定 `127.0.0.1`，健康检查 `GET /api/health`，Worker 用 `openRuntimeDatabase(...,{seedDefaultUser:false})` 并 fail-fast 校验迁移与运行账号。不要修改共享 PostgreSQL 全局配置或占用已有端口。

## 源码结构

```text
server/
  app.ts / index.ts / worker.ts   API 装配、运行入口、后台 Worker（运行时使用 PG）
  auth/                           设备配对、会话 Cookie、角色与用户身份
  db/
    database.ts                   PG 连接池/薄封装、openDatabase/openRuntimeDatabase、createTestDb、demoStore、就绪与角色校验
    migrations.ts                 编号迁移执行与只读 readiness 元数据
    migrations/                   0001 legacy 24 表 / 0002 扩展 / 0003 ops / 0004 media_assets
  services/
    audioClips.ts                 /api/official/audio/:paperId 与 /clip，注册资产/附件路由
    officialAudio.ts              本地只读原音定位/哈希（发布校验与冷备兜底）
    assets/                       RustFS 私有存储、media_assets 授权/删除、Range 响应、Vision 隐私边界、健康检查
    ...                           练习、听力、写作翻译批改、考场计时、听校、Tutor/搜索/AI 回退等
  scripts/
    migrate-database.ts           使用 MIGRATOR_DATABASE_URL 执行编号迁移（含 demo 命名空间）
    sqlite-snapshot.ts            只读 SQLite 快照（显式 --source/--out）
    migrate-sqlite-to-pg.ts       快照导入 PG 并逐表核验
    migration-drill.ts            两轮隔离演练（TEST_DATABASE_URL 独立 schema）
    recover-pg-to-sqlite.ts       PG 安全导出到新 SQLite
    sync-local-sources-to-rustfs.ts / process-asset-cleanup.ts
    import-manifest.ts / prepare-cet4-2025-12-1.ts / tracker-stats.ts
    corpus/                       真卷语料构建/校验/导入（显式源路径）
shared/                           前后端共享类型、题库/音频/时钟/Zod 与自编 fixture
web/                              Vue 3 + Vite 前端
data/manifest/                    2025 全库转录工作清单（保留原始试卷与题位 ID）
data/db/                          忽略入库的旧 SQLite/快照/演练输出（不是运行时真源）
data/sources/                     本地真实素材（不入库；只读冷备）
deploy/                           环境模板、SQL 角色/授权、隔离 Compose/Nginx 模板
tests/                            Vitest 真实 PG 隔离 schema 测试与 Playwright E2E
```

主要页面路由：`/`、`/practice`、`/matching`、`/slots`、`/writing`、`/listening`、`/review`、`/exam`、`/workbench`、`/workbench/:paperId/listening`。`?debug`/`?reserved` 仅调试，不替代后端权限与发布校验。

## 安全、范围与外部依赖

- `.gitignore` 排除 `.env` 及变体、`data/db/`（全部数据库/快照/WAL）、`data/sources/` 真实原卷/音轨/转录、`tests/acceptance-tracker.json`、`docs/reviews/`、`HANDOFF.md`、日志与构建产物。不要强行提交；不要在产品代码或日志中打印密钥、配对码、会话或用户私有素材。
- 真实题库素材仅保存在本机 `data/sources/` 并确保来源合法；不随仓库分发。`shared/demo/` 为自编测试素材，标记 `isFixture: true`，与官方真题隔离；`shared/cet4-dictionary.json` 派生自 ECDICT（MIT），见 `shared/CET4-DICTIONARY-SOURCE.md`。
- 四级范围：清单保留 14 套 784 位置及原 ID，导入严格筛选 2025；正常界面仅展示四级，六级/考研冻结。人工审核、人工听校、整卷发布与正式模考只由服务端校验与本地 PG 状态决定，`auto_aligned`/`draft`/文件名里的 “verified” 不等于人工听校完成，不得改库标志绕过。
- **外部服务禁止默认启用**：不下载/加载/切换/卸载模型，不挤占已有 GPU 服务，不做付费调用与金额计费；无可用模型时仅用审校规则与词法/本地检索，不伪称语义/视觉已完成。没有可用 `data/sources` 真实素材时，只保留清单占位与受限能力，不自动生成官方音频/题面。
- 计时/模式区别：练习计时只是本机倒计时；听力练习按已发布分段/整节辅助；整卷模考由服务端时钟与发布校验控制，交卷冻结只读复盘；听校工作台面向人工审校且默认只读、显式提交才回写；考后复盘与 `/review` 不改变审核状态。

## 可选素材与限制

| 本地文件/工具 | 缺失时的限制 |
|---|---|
| `data/sources/CET4-2025-12-1/original-paper.pdf`、`full-track.m4a`/`.mp3`/`.wav`、`verified-transcript.json` | 首套无真实题面/答案/音频；真实听力播放、裁剪与部分 E2E 不可用 |
| 其他 `data/sources/<paper_id>/` | 对应试卷无法完成真实导入、听校与发布 |
| macOS `afconvert`/`afinfo` 或非 macOS `ffmpeg`/`ffprobe` | 真实音轨无法解码裁剪/探测时长（接口返回解码失败/不可用） |
| RustFS 私有桶配置 | 私有附件上传返回 503；官方整轨回退本地只读原音 |
| `LLM_API_KEY`/视觉模型配置 | 默认强制空密钥并走确定性规则回退 `fallback_unverified`；不会调用真实模型或付费 API |
| 本机 Chrome | Playwright E2E 不可运行；Vitest 不依赖 Chrome |
| `tests/acceptance-tracker.json` | 依赖验收表的测试与 `tracker:stats` 不可用 |
