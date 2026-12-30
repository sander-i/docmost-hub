# Notebook Sync（Docmost → Open Notebook）

把 Docmost 工作区中指定空间的页面同步为 Open Notebook 的文本 source（自动分批、异步索引）。Docmost 仍是唯一编辑源；Open Notebook 只保存同步结果，不反向写回。

本文中的 systemd、路径与配置均为部署示例，需按实际环境替换；不要提交真实令牌或密码。

## 架构

- **Docmost 服务端**：新增静态 Bearer Token 保护的只读拉取 API（全局前缀 `/api`，仅 POST）。不依赖企业版（EE）API Key 模块，未引入新依赖，未修改 Dockerfile。
- **宿主机 worker**：`scripts/notebook-sync/sync.py`，仅 Python 标准库，目标 Python 3.13+。必须运行在宿主机（不是 Docmost 容器内），因为两个服务都只监听宿主机 `127.0.0.1`。
- 同步范围为 Docmost 存活（`deletedAt is null`）空间与页面；已删除页面在 worker 下次运行时会作为 stale 删除其已记录的 source。

## 服务端配置

在 Docmost 服务端环境设置：

| 变量 | 说明 |
|---|---|
| `NOTEBOOK_SYNC_TOKEN` | Notebook Sync API 静态 Bearer Token。留空或未设置时 API 返回 `503`（禁用）。建议 `openssl rand -hex 32` 生成强随机值，**不要复用 `APP_SECRET`**，不要提交真实值。修改后需重启/重新部署 Docmost 才生效。 |

`.env.example` 已加入空占位 `NOTEBOOK_SYNC_TOKEN=`。真实值只应通过部署环境的 secret/env 文件注入。

鉴权：`Authorization: Bearer <token>`（Bearer 大小写不敏感），服务端用 SHA-256 + 常量时间比较；缺失或错误返回 `401`，未配置返回 `503`。API 响应与日志不包含令牌。

## API 契约

所有端点均为 `POST`，路径前缀 `/api`，请求/响应均为 JSON。端点使用 `@SkipTransform()`，因此返回**扁平 JSON**（不套 Docmost 全局 `{ data, success, status }` 包装）。

### `POST /api/notebook-sync/ping`

请求体可为空或 `{}`。用于预检认证与工作区：

```json
{ "ok": true, "workspaceId": "workspace-id" }
```

HTTP 状态：`401` 令牌错误/缺失；`503` 服务端未配置 `NOTEBOOK_SYNC_TOKEN`；`400` 参数错误；工作区未解析时 `401`。

### `POST /api/notebook-sync/manifest`

请求体可选：

```json
{ "spaceIds": ["space-id-1", "space-id-2"] }
```

`spaceIds` 为最多 200 个非空字符串；省略时返回工作区全部存活空间与页面。响应：

```json
{
  "generatedAt": "2026-12-22T00:00:00.000Z",
  "workspaceId": "workspace-id",
  "spaces": [
    { "id": "space-1", "name": "Engineering", "slug": "engineering", "description": "" }
  ],
  "pages": [
    {
      "id": "page-1",
      "slugId": "abc123",
      "title": "入门指南",
      "spaceId": "space-1",
      "spaceSlug": "engineering",
      "spaceName": "Engineering",
      "parentPageId": null,
      "position": 0,
      "path": ["Engineering Docs", "入门指南"],
      "url": "https://docmost.example.com/s/engineering/p/ru-men-zhi-nan-abc123",
      "createdAt": "2026-12-22T00:00:00.000Z",
      "updatedAt": "2026-12-22T00:00:00.000Z"
    }
  ]
}
```

- 仅存活空间/页面；缺失或已删除父页面按根路径处理，路径构造含环保护。
- `path` 为祖先标题 + 自身标题；`url` 使用 `APP_URL`（`getAppUrl()`）拼 `/s/<spaceSlug>/p/<title-slug>-<slugId>`，与 Docmost 导出链接规则一致。
- `description` 缺失时为空字符串；空间按名称、页面按空间名/路径/id 稳定排序。
- `spaceIds` 同时过滤 `spaces` 与 `pages`。

### `POST /api/notebook-sync/pages`

请求体（`pageIds` 必填，1–200 个非空字符串，服务端去重）：

```json
{ "pageIds": ["page-1", "page-2"] }
```

响应：

```json
{
  "generatedAt": "2026-12-22T00:00:00.000Z",
  "pages": [
    {
      "id": "page-1",
      "slugId": "abc123",
      "title": "入门指南",
      "spaceId": "space-1",
      "spaceSlug": "engineering",
      "spaceName": "Engineering",
      "parentPageId": null,
      "position": 0,
      "path": ["Engineering Docs", "入门指南"],
      "url": "https://docmost.example.com/s/engineering/p/ru-men-zhi-nan-abc123",
      "createdAt": "2026-12-22T00:00:00.000Z",
      "updatedAt": "2026-12-22T00:00:00.000Z",
      "markdown": "# 入门指南\n\n...",
      "contentHash": "sha256(markdown UTF-8)"
    }
  ],
  "missingPageIds": ["page-missing"]
}
```

- `markdown` 由页面 Tiptap JSON 经 `jsonToMarkdown` 转换；无内容为 `""`；转换异常时服务端记录 warning 并降级为 `""`。
- `missingPageIds` 包含不存在、已删除、其他工作区或空间已删除的请求 id，保持请求顺序并去重。
- `pages` 保持请求顺序；`contentHash` 为 markdown 的 SHA-256 十六进制。

## 宿主机 worker

### 环境变量

| 变量 | 必填 | 默认值 |
|---|---|---|
| `DOCMOST_SYNC_TOKEN` | 是 | —（与服务端 `NOTEBOOK_SYNC_TOKEN` 相同） |
| `OPEN_NOTEBOOK_PASSWORD` | 是 | —（以 `Authorization: Bearer <password>` 发送） |
| `DOCMOST_BASE_URL` | 否 | `http://127.0.0.1:3010` |
| `OPEN_NOTEBOOK_BASE_URL` | 否 | `http://127.0.0.1:5055` |
| `NOTEBOOK_SYNC_STATE_FILE` | 否 | `./notebook-sync-state.json` |
| `NOTEBOOK_SYNC_CONFIG` | 否 | 未设置（空映射） |

CLI：`--config PATH`、`--state PATH`、`--dry-run`、`--force`、`--verbose`。`--config` / `--state` 覆盖对应环境变量。`--force` 忽略 manifest 哈希与指纹，重建所有已映射页面。

### 配置 JSON

模板见 `scripts/notebook-sync/config.example.json`：

```json
{
  "spaceMap": {
    "engineering": "Engineering Docs",
    "guides": "Guides"
  },
  "defaultNotebook": null,
  "excludeSpaces": ["general"]
}
```

规则：

- 空间的 `slug` 或 `name` 出现在 `excludeSpaces` → 跳过（其已记录 source 视为 stale，下次运行删除）。
- 否则依次按空间 `slug`、空间 `name`、`defaultNotebook` 查找映射；都没有 → 跳过（不发内容请求）。
- 映射值以 `notebook:` 开头 → 直接作为已存在的 Open Notebook notebook id 使用，不查询/不创建。
- 其他映射值 → 视为 Open Notebook notebook **精确名称**：先 `GET /api/notebooks` 精确匹配；不存在时 `POST /api/notebooks`，请求 `{"name": "<名称>", "description": "Synced from Docmost space <spaceName>"}`，成功后将 id 写入状态。
- **注意**：取消映射、移入 `excludeSpaces` 或删除空间，都会让该空间已记录在 state 中的 source 在下次运行被删除；这是同步范围收缩的预期行为。
- 配置 JSON 中不得保存令牌或密码。

### 同步流程与判定

1. 获取 `<state>.lock` 排他非阻塞锁（有 `fcntl` 时 `flock`；重叠运行直接干净退出，退出码 `0`）。创建状态目录，加载 version 1 状态；损坏/版本不符直接失败退出，不改远端。
2. `POST /api/notebook-sync/ping` 预检；`401`/`503` 给出明确错误并以 `1` 退出。
3. `POST /api/notebook-sync/manifest`（`{}`）。若 state 中 `workspaceId` 非空且与 manifest 不一致：立即报错退出 `1`，**不删除任何东西**。ping 与 manifest 的 workspace 不一致同样中止。
4. 按配置解析 notebook；对每个 manifest 页面计算：
   - `manifestHash = sha256(json.dumps({id,title,spaceSlug,spaceName,path,url,updatedAt}, sort_keys=True, ensure_ascii=False))`
   - 与 state 的 `manifestHash` 相同且 notebookId 相同且非 `--force` → 跳过，不拉取内容。
5. state 中存在、但不在当前已映射存活页面集合中的页面 → `DELETE /api/sources/{sourceId}`（`404` 视为已不存在），成功后从 state 移除。**只遍历 state.sources，绝不删除未记录的 source**，因此手工上传的 source（例如未映射笔记本中的已有内容）不受影响。删除失败保留 state 并计入失败。
6. 其余新增/变更/强制页面按每批最多 50 个调用 `POST /api/notebook-sync/pages`，逐页生成：
   - source 标题：`<spaceName> / <path 用 " / " 连接>`，例如 `Engineering / Guides / Getting Started`。
   - source 内容模板：

     ```text
     Docmost 页面：<url>
     Page ID: <id>
     Space: <spaceName>
     Path: <spaceName> / <path 用 " / " 连接>
     Updated: <updatedAt>

     # <title>

     <markdown 或空字符串>
     ```

   - `fingerprint = sha256(title + "\n\0\n" + content + "\n\0\n" + notebookId)`（包含 notebookId，映射变化会重建）。
   - 若返回页 id 在 `missingPageIds` 中：删除其已记录 source（如有）并移除 state。
   - 若指纹、notebookId 未变且已有 sourceId：只更新 `manifestHash` 并跳过重建。
   - 否则 `POST /api/sources/json`：

     ```json
     {
       "type": "text",
       "title": "<source 标题>",
       "content": "<source 内容>",
       "notebooks": ["<notebookId>"],
       "embed": true,
       "async_processing": true
     }
     ```

     不等待 embedding 完成；日志记录返回的 source id 与 `command_id`。
7. 创建成功后先把新 sourceId 原子写入 state（`600` 权限；临时文件 + `os.replace`），再尽力删除旧 sourceId（不同时）：旧 source 删除失败只记 warning，不回滚新 source，也不计为页面失败；state 已指向新 source，旧 source 可能成为孤儿。创建失败则保留旧 state 条目，记录错误，继续其他页面，最终退出码 `2`。
8. `--dry-run` 只读取（ping/manifest/pages/GET notebooks），记录计划动作；不调用任何写 API、不写入/修改 state 文件（也不会创建 lock/状态目录）。
9. 运行结束打印汇总：`Summary: created=... updated=... deleted=... skipped=... failed=...`（dry-run 为 `Summary (dry-run): ...`）。

退出码：`0` 成功或锁冲突跳过；`1` 配置/认证/预检/网络/workspace 不一致/状态损坏等致命错误；`2` 已执行完成但存在页面或 notebook 级失败。

### 状态文件

```json
{
  "version": 1,
  "workspaceId": "workspace-id",
  "notebooks": { "engineering": "notebook:..." },
  "sources": {
    "page-1": {
      "sourceId": "source:...",
      "notebookId": "notebook:...",
      "title": "Engineering / 入门指南",
      "spaceSlug": "engineering",
      "path": ["Engineering Docs", "入门指南"],
      "url": "https://docmost.example.com/s/engineering/p/...",
      "manifestHash": "...",
      "fingerprint": "..."
    }
  }
}
```

不要随意删除或复用旧 state 文件：丢失 state 会导致旧 source 失去记录、无法自动清理并在 Open Notebook 中留下孤儿；换 workspace 前需明确处理旧 state（worker 会拒绝 workspace 不一致的运行）。

## 宿主机运行示例

worker 需要同时访问宿主机上的 `127.0.0.1:3010` 与 `127.0.0.1:5055`。示例仅展示 systemd 部署方式；请将路径替换为实际部署目录，并由部署者手工创建权限受限的环境文件（建议 root 所有、`600`，不要把秘密写进 unit 或配置 JSON）：

```bash
# 先在宿主机设置真实值（示例，不要提交或写入仓库）：
# /etc/notebook-sync/notebook-sync.env  (chmod 600, root:root)
# DOCMOST_SYNC_TOKEN=<与 Docmost 服务端 NOTEBOOK_SYNC_TOKEN 相同>
# OPEN_NOTEBOOK_PASSWORD=<Open Notebook 密码>
# DOCMOST_BASE_URL=http://127.0.0.1:3010
# OPEN_NOTEBOOK_BASE_URL=http://127.0.0.1:5055
# NOTEBOOK_SYNC_CONFIG=/etc/notebook-sync/config.json
# NOTEBOOK_SYNC_STATE_FILE=/var/lib/notebook-sync/state.json
```

`/etc/systemd/system/notebook-sync.service` 示例：

```ini
[Unit]
Description=Sync Docmost pages into Open Notebook
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
User=notebook-sync
Group=notebook-sync
WorkingDirectory=/opt/notebook-sync
EnvironmentFile=/etc/notebook-sync/notebook-sync.env
ExecStart=/usr/bin/python3 -I /opt/notebook-sync/scripts/notebook-sync/sync.py --config /etc/notebook-sync/config.json --state /var/lib/notebook-sync/state.json
TimeoutStartSec=30min
```

`/etc/systemd/system/notebook-sync.timer` 示例：

```ini
[Unit]
Description=Run Notebook Sync periodically

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
```

启用前需部署者自行创建 `notebook-sync` 用户、可写的状态目录、受保护的 env/config/state 文件，并将 `scripts/notebook-sync/` 与文档放到宿主机对应路径。部署后建议先手工运行 `--dry-run --verbose` 核对映射与计划动作，再启用 timer。

## 安全与运维注意

- **仅限回环地址**：worker 假设两个服务都只监听 `127.0.0.1`。若 Docmost 通过反向代理对外暴露，请勿把 `/api/notebook-sync/*` 暴露到公网，或在代理层额外限制来源与速率；令牌仍是最后一道认证。
- **令牌与密码**：只放在宿主机受限环境变量/secret 文件；不要写入配置 JSON、命令行参数（进程列表可见）、日志或仓库。怀疑泄露时立即轮换 `NOTEBOOK_SYNC_TOKEN`（重启 Docmost 并更新 worker 环境）、必要时轮换 Open Notebook 密码。
- **删除边界**：worker 只删除 state 中记录的 sourceId；不枚举/不删除 Open Notebook 其他 source。请备份 state 文件以保留来源记录与幂等能力。
- **项目/内容外泄**：source 内容会发送到本地 Open Notebook 并进入其索引/嵌入流程；不要把不允许进入知识库的机密页面映射进去；可用 `excludeSpaces` 排除。
- **原子性与并发**：state 以临时文件 + `os.replace` 写入并尽量设置 `600`；`<state>.lock` 防止定时器重叠。进程崩溃后下次运行依据 state 恢复；替换来源时旧 source 清理失败可能留下孤儿，需人工按日志清理。
- **服务器测试配置**：`apps/server/package.json` 的 Jest `transformIgnorePatterns` 允许转换 `@sindresorhus/slugify` 及其 ESM 依赖（仅测试需要）；运行时构建不新增依赖，Dockerfile 无需改动。

## 验证

常用验证命令（首次构建 server 前需先构建 workspace 依赖 `@docmost/editor-ext`）：

```bash
cd apps/server && pnpm exec jest notebook-sync --runInBand
pnpm --filter @docmost/editor-ext build && pnpm --filter server build
python3 -m py_compile scripts/notebook-sync/sync.py scripts/notebook-sync/test_sync.py
python3 -I scripts/notebook-sync/test_sync.py -v
```
