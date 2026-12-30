# UPSTREAM

| 项 | 值 |
|---|---|
| 上游仓库 | https://github.com/docmost/docmost |
| 本地 fork 起点 | `4797984`（2026-11-12，单提交快照，无上游历史） |
| 上游许可证 | GNU AGPL v3（见本目录 `LICENSE`） |
| 本地改动摘要 | 新增原生语雀 `.lakebook` 导入器（`feat(import): native Yuque .lakebook importer`）；新增 Notebook Sync 只读拉取 API（2026-12-22） |
| 版本基线 | app server `0.97.0` |

## 注意

- AGPL v3：对外提供网络服务时须向使用者提供完整对应源码。
- 本仓库为单提交快照，**无上游 commit 历史**，无法用 `git merge upstream/master` 升级。
  升级方式：拉上游新版本后重新应用本地改动，再产生新快照。
- 本地改动清单须在本文件持续维护（当前共 2 项）。

## 本地改动

### 1. 原生语雀 `.lakebook` 导入器

- 日期：2026-11-11
- 说明：新增原生语雀 `.lakebook` 导入器（`feat(import): native Yuque .lakebook importer`），保留上游原有导入流程。
- 相关文档：`docs/yuque-import/2026-11-11-plan.md`

### 2. Notebook Sync 拉取 API

- 日期：2026-12-22
- 说明：为外部同步 worker（Open Notebook）新增静态 Bearer Token 只读拉取 API，不需要企业版（EE）API Key 模块，也不引入新依赖。
- 接口（全局前缀 `/api`，仅 POST）：
  - `POST /api/notebook-sync/ping`：认证与工作区预检，返回 `{ ok, workspaceId }`
  - `POST /api/notebook-sync/manifest`：返回当前工作区存活空间与页面元数据（可选 `{ spaceIds }` 过滤）
  - `POST /api/notebook-sync/pages`：按 `pageIds`（每批最多 200，worker 按 50 分批）返回页面元数据、Markdown 与内容 SHA-256
- 环境变量：`NOTEBOOK_SYNC_TOKEN`（留空则禁用该 API；建议 `openssl rand -hex 32` 生成强随机令牌）
- 服务端文件：
  - `apps/server/src/core/notebook-sync/notebook-sync.module.ts`
  - `apps/server/src/core/notebook-sync/notebook-sync.controller.ts`
  - `apps/server/src/core/notebook-sync/notebook-sync.service.ts`
  - `apps/server/src/core/notebook-sync/notebook-sync.guard.ts`
  - `apps/server/src/core/notebook-sync/dto/notebook-sync.dto.ts`
  - 测试：`*.spec.ts`（guard、DTO、service、controller）
  - 修改：`apps/server/src/core/core.module.ts`（注册 `NotebookSyncModule`）
  - 修改：`apps/server/src/integrations/environment/environment.service.ts`（新增 `getNotebookSyncToken()`）
- 配套宿主机同步 worker 与文档：
  - `scripts/notebook-sync/sync.py`（Python 标准库实现）
  - `scripts/notebook-sync/config.example.json`
  - `scripts/notebook-sync/test_sync.py`
  - `scripts/notebook-sync/README.md`
  - `docs/notebook-sync/README.md`
- 修改：`.env.example`（新增 `NOTEBOOK_SYNC_TOKEN=` 说明）
- 修改：`apps/server/package.json`（Jest `transformIgnorePatterns` 允许转换 `@sindresorhus/slugify` 及其 ESM 依赖，仅供测试）
