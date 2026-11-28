# YG 消息转发中继 · Cloudflare Workers 版

把手机通知（微信、短信、QQ、任何应用）转发到自己的 Cloudflare Worker，消息只落在自己的 D1 里，
网页控制台需要密码才能查看。

移植自 [ZXEB/yg-notify-relay](https://github.com/ZXEB/yg-notify-relay)（MIT）：
服务端由 Python 标准库 + SQLite 改为 **Cloudflare Workers + D1**，安卓 App 与网页的接口契约保持不变。

## 一键部署（GitHub Actions）

1. Fork 本仓库（或把代码推到自己的 GitHub 仓库）。
2. 打开仓库 **Settings → Secrets and variables → Actions**，添加两个 Secret：

   | Secret | 说明 |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | Cloudflare API Token，权限至少：**Workers Scripts: Edit**、**D1: Edit** |
   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID（控制台右侧或域名概览页的 Account ID） |

   Token 在 <https://dash.cloudflare.com/profile/api-tokens> 创建，选「Edit Cloudflare Workers」模板后补上 D1 权限即可。

3. 打开仓库 **Actions → 部署到 Cloudflare Workers → Run workflow**（推送到 `main` 也会自动触发）。

工作流会自动完成：

- 创建或复用 D1 数据库 `yg-relay-db`
- 把真实的 `database_id` 回填进 `wrangler.toml`
- 执行 `schema.sql` 初始化表结构（可重复执行，不删数据）
- 部署 Worker，并在运行摘要里输出 Worker 地址

## 首次使用

1. 打开工作流输出的 `https://yg-notify-relay.<你的子域>.workers.dev`。
2. 页面会进入**首次初始化**：设置一个网页密码（至少 8 位）。
3. 初始化完成后会显示**服务器地址**和**接入令牌**（`yg_` 开头），保存好。
4. 手机 App：服务器地址填 Worker 地址，上传令牌填这串令牌。
5. 回到网页即可看到消息；控制台每 4 秒轮询一次新消息。

令牌忘了可以在网页「设置 → 接入令牌」里查看或重置；重置后旧令牌立即失效。

## 手动部署 / 本地开发

```bash
npm install

# 本地：建表 + 起开发服务器（http://127.0.0.1:8787）
npm run db:local
npm run dev

# 线上
npx wrangler d1 create yg-relay-db
# 把输出的 database_id 填进 wrangler.toml
npx wrangler d1 execute yg-relay-db --remote --file=./schema.sql
npx wrangler deploy
```

本地开发状态在 `.wrangler/` 下，删掉即可重置。

## 兼容性

- **安卓端无需改动**：`POST /api/v1/ingest` + `Authorization: Bearer` + `Content-Encoding: gzip`，
  去重主键仍是 `(device_id, event.id)`。
- 网页 API 与 Python 版一致：`/api/session`、`/api/login`、`/api/logout`、`/api/events`、
  `/api/stats`、`/api/devices`、`/api/export`、`/api/clear`、`/api/rotate-token`、`/healthz`。
  另外新增 `GET /api/token`（登录后查看当前令牌）和 `POST /api/setup`（首次初始化）。
- 导出格式 `json` / `jsonl`、游标分页、搜索转义、单批 500 条、请求体 2MB / 解压 8MB 上限均保持一致。

## 与 Python 版的差异

| 项 | Python 版 | Workers 版 |
|---|---|---|
| 运行环境 | Python 3.9+ / SQLite | Cloudflare Workers / D1 |
| 实时推送 | SSE 长连接 | 前端 4 秒轮询（多 isolate 无共享内存，不依赖 Durable Objects） |
| 首次密码 | 启动日志打印一次 | 网页初始化页自行设置 |
| 登录限流 | 进程内存 | D1 表 `login_throttle`，多实例共享 |
| 密码哈希 | PBKDF2-SHA256 200000 次 | 默认 25000 次，可用环境变量调高 |
| 静态资源 | Python 直接读文件 | Workers Assets + `_headers`（CSP 等） |

> PBKDF2 迭代次数默认 25000 是为了适配免费版 Workers 的 10ms CPU 限制。付费版可在
> Workers → Settings → Variables 添加 `YG_PBKDF2_ITERATIONS=100000`（对已有密码哈希不生效，
> 需要重新初始化或重置密码）。初始随机密码本身熵足够高，低迭代次数风险可控。

## 可选配置

在 Cloudflare 控制台 Worker → Settings → Variables and Secrets 添加：

| 变量 | 默认 | 说明 |
|---|---|---|
| `YG_PBKDF2_ITERATIONS` | `25000` | 新密码的 PBKDF2 迭代次数，范围 10000–1000000 |
| `YG_TZ_OFFSET_MINUTES` | `480` | 「今天」统计使用的时区偏移（东八区 = 480） |

## 安全说明

- 手机令牌与网页会话是两套独立凭据；网页密码只存 PBKDF2 哈希，会话是 HMAC-SHA256 签名 Cookie
  （HttpOnly、SameSite=Strict、HTTPS 下自动 Secure，8 小时过期）。
- 登录连续失败 5 次锁定 5 分钟，计数落 D1，换 Worker 实例也不会绕过。
- 前端全部用 `textContent` 渲染消息，静态资源带 CSP；消息正文不写日志。
- D1 里的数据只有你自己能看到；Cloudflare 侧请妥善保管 API Token。

## 目录结构

```
.github/workflows/deploy.yml   GitHub Actions 一键部署
src/worker.js                  路由、上传规范化、鉴权
src/db.js                      D1 查询封装
src/auth.js                    PBKDF2 / HMAC 会话 / Cookie
src/util.js                    工具函数
public/                        网页控制台（index.html / app.js / style.css / favicon.svg / _headers）
schema.sql                     D1 表结构
wrangler.toml                  Worker / D1 配置
```

## 许可证

MIT。原始版权归 [ZXEB/yg-notify-relay](https://github.com/ZXEB/yg-notify-relay) 的
Copyright (c) 2026 ZXEB；本移植版同样以 MIT 发布，详见 [LICENSE](./LICENSE)。
