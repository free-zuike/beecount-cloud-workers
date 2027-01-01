# BeeCount Cloud Workers

BeeCount Cloud 的 Cloudflare Workers 实现 — 原版 [BeeCount-Cloud](https://github.com/TNT-Likely/BeeCount-Cloud) (Python/FastAPI) 的功能对齐移植，部署到 Cloudflare Workers (TypeScript/Hono/D1)。

- 当前对齐基线：上游 `1.13.1`（`390e2b91`），`src/version.ts` 中 `APP_VERSION = '1.13.1'`
- 本移植版定制的部署/上游同步/Preview 与生产隔离策略见下文「CI 与发布策略（本移植版定制）」

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)
![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue)
![License](https://img.shields.io/badge/License-MIT-green)

## 与原版的关系

本项目是 [BeeCount-Cloud](https://github.com/TNT-Likely/BeeCount-Cloud) 的 Cloudflare Workers 移植版，**主要业务功能与 API 行为与原版对齐**，并通过自动差分门禁验证。仍有少量 Cloudflare 平台限制导致的实现差异，以及个别尚未完全对齐的项：

| 差异项 | 原版 | Workers | 原因 / 状态 |
|--------|------|---------|------|
| 数据库 | PostgreSQL/SQLite | D1 (SQLite) | 备份用 D1 Export API 生成 .sqlite3 文件，与原版 VACUUM INTO 等效 |
| 布尔存储 | 原生 boolean | INTEGER 0/1 | SQLite 限制 |
| 附件存储 | 本地文件系统或 S3 | R2 优先，自动回退所有已配置备份远端（S3/B2/WebDAV/FTP/SFTP） | Workers 无本地文件系统；所有附件/头像统一存储在远端 `beecount/` 子目录下 |
| 加密备份 | pyzipper (WZ_AES) | @zip.js/zip.js 加密 ZIP | 使用同一 AES-256 标准，备份文件互通 |
| 密码混淆 | rclone obscure | 无 | 无法运行 rclone CLI |
| 定时任务 | APScheduler (Python 线程) | Workflows + Cron | Workers 运行时限制 |
| 并行备份 | rclone fan-out | Promise.allSettled | Workers 原生并行 |
| 项目事务 | DB transaction (commit/rollback) | db.batch 原子事务 | D1 原生支持 batch 多语句事务，已对齐原版语义 |
| OAuth2 备份 | rclone 处理 OAuth2 | 直接调用 REST API | Workers 内实现 |
| 指标监控 | Prometheus `/metrics` | Prometheus `/metrics` | 已对齐 |
| 注册控制 | 环境变量 REGISTRATION_ENABLED | 环境变量 REGISTRATION_ENABLED | 已对齐 |
| 前端部署 | 前后端分离部署 | Workers Assets 同域部署 | 一起部署到同一 Workers 域名，无需跨域配置 |
| 图像缩略图 | Pillow 将任意常见图片缩为 ≤640 JPEG（quality 78） | 优先通过 Cloudflare Images binding 对 R2/备份远端原图生成 ≤640 JPEG（scale-down, quality 78）；无 binding 或额度/临时异常时 PNG 走纯 JS，JPEG/WebP/GIF 回退原图 | 常见格式已对齐；R2 图片属于 Images 外部图片，仅消耗 Free 计划 5,000 次唯一变换/月，超额返回 9422 不扣费 |
| MCP 本地文件桥接 | `scripts/mcp_local_files.py` 在客户端读取本地 `file_path` 后上传 | MCP 服务端 `upload_attachment` 接收 `content_base64`/`file_name` | Worker 无法读取用户本机文件；上传与校验行为由测试覆盖 |
| SPA 兜底路由 | FastAPI 末尾注册 `GET /{full_path:path}` | `upstreamRouter` + `spaMiddleware` + `ASSETS` 按相同语义处理 | 实现位置不同，行为已对齐 |
| Schema 扩展 | 上游核心表 | 核心表列/约束对齐；保留本地扩展表、性能索引与 DB 默认值 | Workers 部署向导/设置/缓存/恢复等需要；详见 `docs/schema-parity-audit.md` |
| 部署 / 发布策略 | Docker 镜像仅在版本 tag 发布 | `main` 推送部署独立 Preview 环境；版本 tag 才生产部署 | 本移植版新增，Preview 与生产使用独立 Worker/D1/R2/DO/Workflow，详见下文 |
| 上游同步门禁 | 无内置差分门禁 | `Upstream parity check` + `Upstream unreleased validation` | 自动对齐上游 PR/tag；未发布提交只读校验，不自动合并、不触发生产部署 |
| 时间字段序列化 | SQLite 场景为 naive UTC，PostgreSQL 保留时区 | 对外时间字段统一返回带 `Z` 的 UTC ISO | 避免 Web/App 在 UTC+8 等本地时区解析出现 8 小时偏差 |
| `happened_at` 存储格式 | SQLAlchemy DateTime 列（naive UTC） | `read_tx_projection.happened_at` 统一为固定 3 位毫秒 UTC `Z` 文本，schema v13 一次性归一化历史行 | 历史上 App 推送（`.000Z`）、Web 写入（`+00:00`）、导入（无小数）多格式混存，按文本比较的排序与日期边界会错乱 |
| 交易列表并列排序 | `ORDER BY happened_at DESC, tx_index DESC`，并列顺序随查询计划而定（多账本 `IN` 走临时排序时不固定） | 末尾补 `rowid ASC` 作为并列 tie-break | 单账本仍走 `ix_read_tx_ledger_time` 索引扫描，输出与原版一致；多账本「全部账本」视图并列顺序固定为写入顺序，与 App 一致 |
| 备份恢复 | 停服后用备份文件整体替换 sqlite 文件 | 按外键依赖排序（父表先导）+ `ON CONFLICT DO UPDATE` 逐表导入 D1，再归一化 `happened_at`、重建协议形状的 sync_changes | D1 每个查询都在隐式事务中且 `foreign_keys=on`，`PRAGMA foreign_keys = OFF` 无效（实测）；`INSERT OR REPLACE` 会先 DELETE 触发级联，备份按表名字母序 dump 则子表先于 `users`/`ledgers` 导入会整批外键失败 |

### 对齐范围与已知差异

- **已对齐并由 CI 门禁覆盖**：REST 原始响应差分（188 个用例，覆盖上游 150 条路由）、HTTP 协议/CORS/SPA/参数校验矩阵、OpenAPI 快照、MCP 工具目录/参数校验/传输层，以及上游 89 个测试文件的映射覆盖。
- **前端对齐与漂移门禁**：前端基于上游官方前端同步，本地定制逐项登记在 `scripts/parity/frontend-drift-manifest.json`。`scripts/parity/check-frontend-drift.mjs` 用 git blob hash 逐文件比对上游 `frontend/`：上游新增文件、改动未登记文件、或改动已登记的 fork 定制文件都会让 CI 失败，无需人工定期核对。上游 `1.13.1` 的沉浸式年度报告播放器（#185/#186，含 `/read/ledgers/:id/annual-story` 调用）已同步。
- **图像缩略图**：通过 Cloudflare Images binding 对 R2/备份远端原图生成缩略图；无 `IMAGES` binding、Images 免费额度耗尽（9422）或临时异常时，PNG 回退纯 JS 缩略图，JPEG/WebP/GIF 返回原图，不影响原图读取/下载。
- **平台架构例外（不要求逐字复刻，行为由对应测试覆盖）**：
  - 备份/恢复执行器：Worker 由 JS backup-executor 直连 S3/WebDAV/SFTP/FTP 等远端，并用 D1 快照同步恢复；无 rclone 子进程、本地文件系统与 restore 状态机。
  - SQLite 生命周期与快照：D1 为请求级无状态连接，快照通过 D1 Export API + sql.js 生成；不支持本地 WAL/busy_timeout/VACUUM INTO。
  - MCP 本地文件桥接：Worker 不运行读取本机路径的客户端脚本，改由客户端 base64 上传。
  - SPA 路由：由中间件和静态资源 binding 兜底，不单独注册上游 catch-all 路由。
- 详细例外记录见 `scripts/parity/coverage-manifest.json` 与 `docs/schema-parity-audit.md`。

### CI 与发布策略（本移植版定制）

- **Upstream parity check**（`.github/workflows/parity.yml`）
  - 在 push / PR / 每日定时任务中从上游重新生成 golden、OpenAPI、路由表、MCP 目录并运行 28 个差分测试文件；同时运行前端漂移门禁（对比上游 `frontend/` 文件，未同步/未登记即失败）。
  - 分支名包含上游 PR 编号时（如 `feat/upstream-*-191`、`feat/upstream-193-latest`），自动通过 GitHub API 解析对应 PR 合并提交，并结合本地最近 release tag 反向隔离前置 PR，只校验当前分支对应的上游改动。
  - `main` / 不带上游 PR 编号的分支默认对齐上游**最新 release tag**，不直接使用 upstream main 上未发布的提交作为稳定基线。
- **Upstream unreleased validation**（`.github/workflows/upstream-unreleased.yml`）
  - 每日/手动检查上游「最新 release tag → upstream main」之间的未发布提交；有提交时只读运行 parity 校验与前端漂移门禁并上传报告，**不自动合并、不触发生产部署**。
- **Deploy to Cloudflare Workers**（`.github/workflows/deploy.yml`）
  - 任何仓库（包括普通 Fork）推送到 `main`：完整校验后只部署独立 Preview 环境，不读写生产数据。
  - 推送版本 tag（`x.y.z` / `vx.y.z`）：校验 `src/version.ts` 的 `APP_VERSION` 与 tag 一致、且上游存在同名 release tag 后，才执行 `wrangler deploy` 生产部署。
  - 手动触发：`workflow_dispatch` 默认 `preview`，可显式选择 `production`。
- **Preview / Production 资源隔离**

  | 资源 | Production | Preview |
  |------|------------|---------|
  | Worker | `beecount-cloud-workers` | `beecount-cloud-workers-preview` |
  | D1 | `beecount-cloud` | `beecount-cloud-preview`（自动创建） |
  | R2 | `beecount-storage` | `beecount-storage-preview`（自动创建并绑定） |
  | Durable Object | `BeeCountDO` | 独立命名空间 `BeeCountDO` |
  | Workflow | `backup-workflow` | `backup-workflow-preview` |
  | Cron | `* * * * *` | 无定时触发器 |
  | `JWT_SECRET` | 生产独立配置 | 独立 secret；优先 `PREVIEW_JWT_SECRET`，未配置时首次生成并持久保留 |
  | `CLOUDFLARE_API_TOKEN` | 生产 Worker Secret | 不注入生产 token |

  - Preview URL（如 `https://beecount-cloud-workers-preview.<subdomain>.workers.dev`）公开可访问但使用独立数据库/R2，不影响生产数据；仅供测试验证，不在普通用户文档中宣传。
- **Release / tag 策略**
  - `1.13.1` 的 tag 与 Release 已固定，不再回写或移动；后续日常同步只推送 `main` 自动部署 Preview 环境。
  - 不自动创建新 tag / Release；仅在明确发版需求时才新建版本 tag 触发生产部署。
- **本地定制保留**
  - 同步上游官方前端时只合并对齐所需改动；本地定制（首次部署初始化向导 SetupForm、BatchTxItem 多币种展示字段、备份日志/恢复流程差异、Cloudflare R2 备份远端、Workers 请求日志来源、Service Worker 缓存修复、许可证/依赖元数据等）逐项登记在 `scripts/parity/frontend-drift-manifest.json`，由前端漂移门禁校验：上游修改这些文件或新增文件时 CI 会失败，提醒 review 同步并更新清单。

### 本地全量验证命令

```bash
npm test -- --run
npx tsc --noEmit --pretty false --project tsconfig.json
npm run check:schema
cd frontend && pnpm test && pnpm build && cd ..
node scripts/parity/check.mjs --upstream-dir .parity/upstream --python python
# 前端漂移门禁（需先 git add 改动；上游 checkout 到 .parity/upstream 或传 --upstream-dir）
node scripts/parity/check-frontend-drift.mjs --upstream-dir .parity/upstream
```

## 备份

备份文件格式与原版完全兼容，文件名 `YYYYMMDD-HHMMSS.tar.gz`（明文）或 `.zip`（AES-256 加密）。

| 文件 | 说明 |
|------|------|
| `db.sqlite3` | 标准 SQLite 二进制（D1 Export API 导出，等效原版 VACUUM INTO） |
| `meta.json` | 元数据 |
| `.jwt_secret` | JWT 签名密钥（从环境变量读取） |
| `attachments/` | 附件 |
| `db.json` | 未配置 `CLOUDFLARE_API_TOKEN` 时的回退格式，仅生成此文件，仍可通过 Web 恢复 |

**注意**：`db.sqlite3` 生成依赖 `CLOUDFLARE_API_TOKEN`（D1.Read 权限），未配置时跳过 `db.sqlite3`。

与原版差异：

| 差异项 | 原版 | Workers |
|--------|------|---------|
| SQLite 生成 | VACUUM INTO（本地文件系统） | D1 Export API（REST API，不耗 CPU） |
| 加密 | pyzipper WZ_AES | @zip.js/zip.js AES-256（同一标准） |
| 附件来源 | 本地文件系统 hardlink | S3 兼容对象存储（R2 优先，无 R2 自动回退 S3） |
| Token 依赖 | 无 | 需 `CLOUDFLARE_API_TOKEN`，否则无 `db.sqlite3` |

### OAuth2 远端授权（Google Drive / OneDrive / Dropbox）

这三个远端是 OAuth2 授权模式，配置时除 `client_id / client_secret` 外，还需要一个 `OAuth Token (JSON)`。OAuth 协议要求**首次授权必须由用户在浏览器中登录并点"允许"**（访问私人文件的安全要求，无法跳过），之后 token 过期由服务端自动刷新，只需授权一次。

**通用流程**（backend_type 选 `drive` 时 provider 填 `drive`，`onedrive` → `onedrive`，`dropbox` → `dropbox`）：

1. **创建应用拿到 Client ID / Client Secret**（见下表各提供商入口）
2. **配 Redirect URI**：在提供商应用设置里添加

   ```
   https://<你的workers域名>/api/v1/admin/backup/remotes/oauth2/callback
   ```

3. **浏览器打开授权链接**（构造方式见"授权链接模板"，替换 client_id）→ 登录并点允许
4. 页面跳回回调地址，**显示授权码 code**
5. **用 code 换 token**（服务器端点已实现，无需 rclone）：

   ```bash
   curl -X POST https://<你的workers域名>/api/v1/admin/backup/remotes/oauth2/token \
     -H "Content-Type: application/json" \
     -d '{"code":"<回调页显示的code>","provider":"drive|onedrive|dropbox","client_id":"<你的ClientID>","client_secret":"<你的ClientSecret>"}'
   ```

   返回 JSON 中的 `token` 对象（含 `access_token` / `refresh_token`）即第三个字段 **OAuth Token (JSON)**，整体填入。

#### 各提供商授权链接模板

| 提供商 | Client ID/Secret 入口 | 授权链接 |
|---|---|---|
| **Google Drive** | [Google Cloud Console](https://console.cloud.google.com/apis/credentials) → OAuth 2.0 客户端（Client ID 选 Web） | `https://accounts.google.com/o/oauth2/v2/auth?client_id=<CI>&redirect_uri=<回调>&response_type=code&scope=https://www.googleapis.com/auth/drive.file&access_type=offline&prompt=consent&state=drive` |
| **OneDrive** | [Azure 应用注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps) → 认证 → 添加"移动/桌面或 Web"平台 | `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=<CI>&redirect_uri=<回调>&response_type=code&scope=offline_access Files.ReadWrite&state=onedrive` |
| **Dropbox** | [Dropbox App 控制台](https://www.dropbox.com/developers/apps) → Scoped access（权限勾 `files.content.write/read`） | `https://www.dropbox.com/oauth2/authorize?client_id=<CI>&response_type=code&redirect_uri=<回调>&token_access_type=offline&state=dropbox` |

> ⚠️ 三个都**必须带 offline/token_access_type=offline 参数**，否则换不到 `refresh_token`，授权过期后会失败。code 有效期很短（分钟级），拿到后尽快换 token。

## 功能特性

- 🚀 **全球边缘部署** — 部署到全球 200+ 边缘节点
- 💾 **D1 SQLite 数据库** — 免费 5GB 存储空间
- 🔐 **JWT 认证** — 安全的基于令牌的认证，支持双因素认证 (TOTP)
- 👤 **首次部署初始化向导** — 创建管理员账户并设置服务器时区
- 📂 **自动创建默认分类** — 创建账本时自动初始化默认分类
- 📎 **多类型远端备份** — S3/B2/R2/WebDAV/FTP/SFTP/Google Drive/OneDrive/Dropbox
- 🔄 **自动保留策略** — 定时备份后自动清理超期文件
- 🤖 **AI 集成** — 支持 OpenAI 兼容 API（智谱、DeepSeek 等）与 MCP / PAT
- 📅 **年度报告与年度提醒** — 年度账本故事与跨端年度提醒状态
- 📊 **150 条上游路由** — 覆盖所有 BeeCount Cloud API 功能
- 🔄 **完整同步协议** — 支持增量同步、共享账本、多设备
- 💰 **预算管理** — 总预算/分类预算，支持 month_start_day
- 📊 **跨账本统计** — 工作区聚合分析、净值趋势

## 快速部署

### 方式一：使用一键部署脚本（推荐）

```bash
git clone https://github.com/free-zuike/beecount-cloud-workers.git
cd beecount-cloud-workers
npm install
chmod +x setup.sh
./setup.sh
```

### 方式二：GitHub Actions 自动部署

1. **创建 Cloudflare API Token**
   - 打开 Cloudflare → 右上角头像 → **My Profile** → **API Tokens**
   - 点击 **Create Token** → **Create Custom Token**
   - **Token Name**：`beecount-cloud-workers-deploy`（或你喜欢的名字）
   - **Edit Permissions**：
     - 搜索 `Workers` → 添加 **Edit**（Worker Scripts 部署权限）
     - 搜索 `D1` → 添加 **Edit**（D1 数据库创建 + 导出备份所需）
   - **Zone Resources**：`All zones` 或选择你的域名所属 Zone
   - **Account Resources**：选择你的账号（必选）
   - **Continue to summary** → **Create Token**
   - 复制生成的 Token 值（只显示一次，妥善保存）

2. Fork 仓库到你自己名下

3. 打开 Fork 后的仓库 → **Settings** → **Secrets and Variables** → **Actions** → **New repository secret**
   - Name：`CLOUDFLARE_API_TOKEN`
   - Value：粘贴第 1 步复制的 Token
   - 点 **Add secret**

4. 部署规则（所有仓库统一：先预览验证，发版才生产）
   - **推送到 main（未发布版本）**：自动跑完整校验，并部署独立 Preview 环境供测试，普通用户与开发者都不会直接改生产：
     - 独立 Worker：`beecount-cloud-workers-preview`（如 `https://beecount-cloud-workers-preview.<subdomain>.workers.dev`）
     - 独立 D1 数据库：`beecount-cloud-preview`（自动创建，不读写生产 `beecount-cloud`）
     - 独立 R2 Bucket：`beecount-storage-preview`（R2 启用时自动创建并绑定）
     - 独立 Durable Object / Workflow 命名空间，不配置 cron 定时触发器
     - 独立 `JWT_SECRET`（优先使用 GitHub Secret `PREVIEW_JWT_SECRET`；未配置时仅在预览 Worker 首次创建时随机生成并持久保存，后续部署保留现有 secret，不会因重新部署退出登录）
   - **推送版本 tag（如 `1.13.1`）**：校验通过且 `src/version.ts` 中 `APP_VERSION` 与 tag 一致、上游存在同名 release tag 后，才执行 `wrangler deploy` 生产部署
   - **手动触发**：Actions → `Deploy to Cloudflare Workers` → Run workflow，默认 `preview`，可显式选 `production`
   - `CLOUDFLARE_ACCOUNT_ID` 和 `D1_DATABASE_ID` 由 CI 通过 Token 自动解析注入，无需手动配置
   - 上游未发布提交由 `Upstream unreleased validation` 每日单独只读校验（最新 release tag..upstream main），不自动合并、不触发生产部署

> 💡 权限说明：Token 使用 **Workers: Edit + D1: Edit** 权限，覆盖 Worker 部署、D1 数据库创建、D1 Export API 生成 `db.sqlite3` 备份三项操作，Fork 用户开箱即用。

### Fork 同步上游更新

Fork 后 GitHub **不会自动**同步上游的新代码，需要手动同步或启用定时同步：

- **一键同步**：Fork 仓库 → **Actions** → **Sync from upstream** → **Run workflow**，即可同步上游最新代码。Fork 无本地提交时直接对齐上游历史（可快进、无分叉），有本地提交时自动合并保留双方历史
- **每天自动同步**：GitHub 默认**禁用 fork 里的定时任务**，需在 Fork 仓库 → **Settings** → **Actions** → **General** 中启用 Scheduled workflows，之后每天凌晨 3 点自动检查

### 方式三：手动部署

```bash
npm install
npx wrangler login
npx wrangler d1 create beecount-cloud
# 数据库表结构由代码自动创建（首次请求时自动执行迁移），无需手动执行 SQL
npm run deploy
```

## 首次使用

1. 访问 Cloudflare Workers URL
2. 在初始化页面填写管理员邮箱、密码（至少 6 位）、时区，点击"完成初始化"
3. 生产环境关闭注册：Cloudflare Dashboard → Workers → Settings → **Variables and Secrets** → 添加变量 `REGISTRATION_ENABLED` = `"false"`（字符串，含双引号）

## 配置

### wrangler.toml

```toml
name = "beecount-cloud-workers"
main = "src/index.ts"
compatibility_date = "2026-06-18"
compatibility_flags = ["nodejs_compat"]

[triggers]
crons = ["* * * * *"]

# 完整生产配置见仓库 wrangler.toml；Preview 环境独立配置见 wrangler.preview.toml

[alias]
tslib = "tslib"
"@modelcontextprotocol/sdk" = "./node_modules/@modelcontextprotocol/sdk/dist/esm/index.js"
"ssh2/lib/protocol/crypto/poly1305.js" = "./shims/ssh2-poly1305.js"
"age-encryption" = "./node_modules/age-encryption/dist/index.js"

[[d1_databases]]
binding = "DB"
database_name = "beecount-cloud"
database_id = "你的数据库ID"

[[durable_objects.bindings]]
name = "BEECOUNT_DO"
class_name = "BeeCountDO"

# Cloudflare Images binding（缩略图）：R2/备份远端图片缩略图变换
# Free 计划含 5,000 次唯一变换/月；超出 9422 时自动回退纯 JS PNG/原图
[images]
binding = "IMAGES"

# R2 对象存储（可选）：无信用卡账户可注释掉以下三行，附件/头像将自动使用已有的备份远端
# [[r2_buckets]]
# binding = "R2"
# bucket_name = "beecount-storage"

# ⚠️ 若不开 R2 且未配置任何备份远端，附件和头像将不可用（不会报错）
# 建议：在后台「远端备份」至少配置一个远端（如 Backblaze B2 免费额度），附件和头像即可正常使用

[[workflows]]
name = "backup-workflow"
binding = "BACKUP_WORKFLOW"
class_name = "BackupWorkflow"

[vars]
API_PREFIX = "/api/v1"
CLOUDFLARE_ACCOUNT_ID = "你的Cloudflare账户ID"
D1_DATABASE_ID = "你的数据库ID"
# CLOUDFLARE_API_TOKEN 在 CI 部署时自动注入，或手动设置 Secret

[observability]
enabled = true

[assets]
directory = "./frontend/apps/web/dist"
binding = "ASSETS"

# JWT_SECRET 通过 Cloudflare Dashboard → Secrets 设置
# 或 CLI: npx wrangler secret put JWT_SECRET
```

### AI 配置

在用户资料的 `ai_config_json` 中配置：

```json
{
  "providers": [{
    "id": "zhipu_glm",
    "apiKey": "your-api-key",
    "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
    "textModel": "glm-4-flash",
    "visionModel": "glm-4v-flash"
  }],
  "binding": {
    "textProviderId": "zhipu_glm",
    "visionProviderId": "zhipu_glm"
  }
}
```

#### AI 文档问答（RAG）

Web 端 `⌘K` 的 AI 助手会基于 BeeCount 官方文档回答使用问题（附来源链接）。部署者需额外配置 **server 侧 embedding key**（把用户问题转成向量去文档库检索；免费额度足够，参考 [SiliconFlow](https://siliconflow.cn)）：

```bash
# 部署后执行（敏感配置走 Secret，禁止放 wrangler.toml [vars]）
npx wrangler secret put EMBEDDING_API_KEY
```

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `EMBEDDING_API_KEY` | （空） | **必需**：不配则 AI 问答返回 503、健康页索引卡片显示"不可用"；不影响记账/同步/备份 |
| `EMBEDDING_MODEL` | `BAAI/bge-m3` | 必须与索引构建用模型一致，否则检索结果无意义 |
| `EMBEDDING_BASE_URL` | `https://api.siliconflow.cn/v1` | OpenAI 兼容 `/embeddings` 端点 |
| `RAG_INDEX_SOURCE_URL` | `https://raw.githubusercontent.com/TNT-Likely/BeeCount-Website/main/data` | 官方文档索引源 |
| `RAG_INDEX_REFRESH_INTERVAL_SECONDS` | `21600`（6h） | cron 自动刷新间隔 |

部署后手动拉取一次索引：Web 后台「设置 → 健康」→ **AI 文档索引**卡片 → **立即更新**；或 `POST /api/v1/admin/rag/refresh`。

## API 端点

### 认证
- `POST /auth/register` — 注册新用户（REGISTRATION_ENABLED=false 时禁用）
- `POST /auth/login` — 登录（支持 2FA TOTP）
- `POST /auth/refresh` — 刷新 JWT 令牌
- `POST /auth/logout` — 登出
- `GET /auth/me` — 当前用户信息

### 双因素认证
- `GET /2fa/status` — 查询 2FA 状态
- `POST /2fa/setup` — 生成 TOTP secret
- `POST /2fa/confirm` — 确认启用 2FA
- `POST /2fa/verify` — 2FA 验证（登录时）
- `POST /2fa/disable` — 禁用 2FA
- `POST /2fa/recovery-codes/regenerate` — 重新生成恢复码

### 管理员
- `GET /admin/overview` — 系统概览
- `GET /admin/users` — 用户列表
- `POST /admin/users` — 创建用户（is_admin 强制 false）
- `PATCH /admin/users/:id` — 更新用户（不可禁用管理员）
- `DELETE /admin/users/:id` — 软删除用户
- `POST /admin/users/:id/password` — 修改密码
- `GET /admin/devices` — 设备列表（支持 deduped/sessions 视图）
- `POST /admin/devices/:id/revoke` — 撤销设备
- `DELETE /admin/devices/:id` — 删除设备
- `GET /admin/logs` — 审计日志

### 同步（移动端）
- `POST /sync/push` — 推送增量变更（LWW 冲突解决）
- `GET /sync/pull` — 拉取增量变更（支持共享账本）
- `GET /sync/full` — 全量同步快照
- `GET /sync/ledgers` — 获取可访问账本列表

### CRUD 操作
- `/read/ledgers/*` — 查询账本/交易/账户/分类/标签/预算
- `/write/ledgers/*` — 创建/更新/删除
- `/workspace/*` — 跨账本统计/分析/邀请

### 备份

- `GET /admin/backup/remotes` — 备份远端列表
- `POST /admin/backup/remotes` — 创建备份远端
- `GET /admin/backup/schedules` — 备份计划列表
- `POST /admin/backup/run-now` — 立即备份
- `POST /restore-from-r2` — 从 R2 恢复数据

**支持远端类型**：S3、B2、R2、WebDAV、FTP、SFTP、Google Drive、OneDrive、Dropbox

OAuth2 远端（Google Drive/OneDrive/Dropbox）需配置 `client_id`、`client_secret`、`refresh_token`。

### 导入

- `POST /import/upload` — 上传 CSV/TSV/XLSX 文件解析
- `POST /import/:token/preview` — 预览导入结果
- `POST /import/:token/execute` — 执行导入（SSE 进度流）

### 共享账本

- `POST /workspace/ledgers/:id/invites` — 生成邀请码
- `GET /workspace/ledgers/:id/invites` — 列出活跃邀请
- `DELETE /workspace/ledgers/:id/invites/:code` — 撤销邀请
- `POST /workspace/invites/:code/preview` — 预览邀请详情
- `POST /workspace/invites/:code/accept` — 接受邀请
- `GET /invite/:code` — 邀请链接重定向（需配置 `INVITE_SHARE_ORIGIN`）

## 项目结构

```
beecount-cloud-workers/
├── src/
│   ├── index.ts              # 入口，路由注册
│   ├── auth.ts               # JWT 签发/验证
│   ├── middleware/auth.ts    # 认证中间件
│   ├── lib/
│   │   ├── tar.ts            # tar.gz 创建
│   │   ├── sqlite-writer.ts  # SQLite 文件创建
│   │   ├── encryption.ts     # AES-256-GCM 加密
│   │   ├── ws-manager.ts     # WebSocket 管理
│   │   ├── audit.ts          # 审计日志
│   │   ├── s3.ts             # S3 签名/上传/列出/删除
│   │   ├── ftp.ts            # FTP 客户端
│   │   ├── sftp.ts           # SFTP 客户端
│   │   ├── oauth2-storage.ts # OAuth2 云存储（Google Drive/OneDrive/Dropbox）
│   │   └── zip-lib.ts        # ZIP 加密
│   ├── routes/               # API 路由
│   │   ├── auth.ts           # 认证
│   │   ├── two_factor.ts     # 2FA
│   │   ├── sync.ts           # 同步协议
│   │   ├── admin.ts          # 管理端点
│   │   ├── read.ts           # 查询端点
│   │   ├── write.ts          # 写入端点
│   │   ├── workspace.ts      # 跨账本
│   │   ├── profile.ts        # 用户资料
│   │   ├── attachments.ts    # 文件管理
│   │   ├── admin_backup.ts   # 备份管理
│   │   ├── backup.ts         # 数据修复
│   │   ├── csv.ts            # CSV 导出
│   │   ├── import_data.ts    # CSV/TSV/XLSX 导入
│   │   └── devices.ts        # 设备管理
│   ├── services/
│   │   ├── backup-executor.ts # 备份执行
│   │   ├── backup-retention.ts# 备份保留策略
│   │   ├── restore-service.ts # 恢复服务
│   │   ├── import_data/      # 数据导入（parser/transformer/stats）
│   │   └── data-cleanup/     # 孤立数据清理
│   └── do/
│       └── index.ts          # Durable Object（WS/日志/锁/导入缓存）
├── wrangler.toml             # Cloudflare 配置
└── .github/workflows/        # CI/CD 自动部署
```

## 数据库

数据库表结构由代码自动创建（`src/db/schema.ts` 中的 `CREATE TABLE IF NOT EXISTS` 在首次请求时执行），无需手动执行 SQL。

## 本地开发

```bash
npm install
npx wrangler d1 create beecount-cloud --local
npx wrangler dev
```

## 许可证

MIT
