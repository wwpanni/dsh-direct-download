# dsh-direct-download

DeepSeek Harness（DSH）插件，包含两个可开关的功能：

1. **直链下载**：在文件右键「⋯」菜单里增加「直链下载」，通过受 DSH 登录保护的同源 HTTP 路由把原文件流式传给浏览器或手机系统下载器。
2. **消息编辑**：在已发送的用户消息旁增加铅笔按钮，像 ChatGPT 一样弹窗编辑并重新回复（通过 `rewind` 分支替换原会话）。

插件管理页里还有本插件的 **控制台**，可以显示这两个功能并分别开关（设置按 profile 保存在 `profiles/web/dsh-direct-download.json`，默认全部开启）。

**解决什么问题**：DSH 内置的「下载」菜单会先调用 `workspaceFiles.readBytes` 把整个文件读进内存再在浏览器里生成 Blob，默认完整文件上限是 **32 MiB**（另一个 `/api/file` 路由上限 50 MiB），所以 200 MB 左右的 APK、安装包会报：

> 无法保存文件，请检查源文件和目标位置后重试

本插件改为 **认证后的 HTTP 流式下载**（`Content-Disposition: attachment` + `Content-Length` + `Accept-Ranges`），没有 32 MiB 上限，支持断点续传；浏览器走自带下载管理器，Android DSH Web Phone App 的 WebView 会把它交给系统 DownloadManager（写入「下载记录」）。

## 功能

- 文件「⋯」菜单新增「直链下载」，原有「下载」保持不变
- 流式传输（256 KiB 分块 + 背压），不把大文件读进 Node/WebView 内存
- 支持 HTTP `Range`（206 Partial Content）断点续传
- 文件名 UTF-8（`filename*=UTF-8''…`）与 ASCII 回退
- 只读、仅 `GET`/`HEAD`
- 用户消息行动作栏新增「编辑消息」铅笔按钮（仅 DSH 0.4.x 的 `conversation.chat.user-actions` 插槽可用时显示）
- 编辑弹窗：预填原文，提示「编辑此消息后，原来的回复将被替换，模型会按新内容重新回复」，支持 `Ctrl/Cmd+Enter` 发送、`Esc` 取消
- 发送编辑后：Host 在当前消息之前创建 `origin: 'rewind'` 的子会话、把编辑后的文本重新发给它、并归档原会话；前端打开新子会话
- **控制台**：DSH 插件管理 → 打开 `dsh-direct-download` 页面，可分别开启/关闭「直链下载」和「消息编辑」；关闭后对应菜单/按钮立即消失，Host 路由也会拒绝请求

## 工作原理

- **Host 侧**：在 DSH `webServer` 上注册 `GET|HEAD /api/direct-download?sessionId=…&path=…`
  - 路由 `auth: 'required'`，只接受已登录的 DSH `owner` 会话（未登录返回 401/302）
  - 用 `ctx.get('workspaceFiles').scopeOf(sessionId)` 取当前会话的工作区根目录（兼容 0.3.x 的 `workspaceRoot` 与 0.4.x 的 `roots[{host, rootDir}]`）
  - `realpath` 后确认文件位于工作区根目录内，拒绝隐藏路径（`.xxx` 文件/目录）和隐藏文件
  - `O_NOFOLLOW` 打开文件，基于打开的 fd 做 stat 与流式读取
  - 响应带 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`X-Accel-Buffering: no`
- **Client 侧**：向 `contextMenus` 注册 `target: 'file'` 的「直链下载」；点击后把同源 URL 放进一个隐藏 iframe 触发下载（不使用 `fetch`/`Blob`，也不走手机 App 的 blob→base64 桥）
- **消息编辑**：Client 通过 `conversation.chat.user-actions` 插槽给每条可编辑的用户消息加铅笔按钮；Host 路由 `POST /api/dsh-direct-download/edit` 做三件事：
  1. `ctx.get('sessionController').forkSession(sessionId, () => ({ cut: { kind: 'message-before', messageId }, meta: { origin: 'rewind', parentSession: sessionId } }))`
  2. `controller.prompt({ requestId, sessionId: childId, mode: 'queue', content: [{ type: 'text', text }] })`
  3. `ctx.get('workspaceRegistry').archiveSession(sessionId, { stopActivity: true })`（源会话归档，子会话占据其位置）

  `message-before` 切割点会保留该用户消息之前的所有已完成步骤，并把当前轮次之前的记录继承给新子会话；原消息中的图片/附件不会带入新消息（只保留文本，弹窗里会提示）。如果编辑的是会话里的**第一条用户消息**（它前面没有可继承的已完成轮次，`message-before` 无切割点），会自动改为新建一条同样工作区/预设的会话并发送编辑后的文本，再归档原会话。
- **控制台/开关**：Host 在 `GET|POST /api/dsh-direct-download/settings` 读写设置；Client 在插件管理 `plugins.bundle.config` 插槽（key 为包名 `dsh-direct-download`）注册控制台组件，并缓存设置用于菜单与编辑按钮的条件显示。

## 安装

来源：<https://github.com/wwpanni/dsh-direct-download>

### 方式 1：按 GitHub 仓库安装（推荐，重装后一条命令）

```bash
dsh plugin --profile web add github:wwpanni/dsh-direct-download
```

或使用 HTTPS 仓库地址：

```bash
dsh plugin --profile web add git+https://github.com/wwpanni/dsh-direct-download.git
```

安装后 **重启 DSH**（或在管理面板里重启），然后刷新网页。插件管理器会把 `dsh-direct-download` 自动加入 `dsh.profile.bundles`。

### 方式 2：本地目录安装

```bash
git clone https://github.com/wwpanni/dsh-direct-download
dsh plugin --profile web add ./dsh-direct-download
```

也可以把目录放进 `profiles/web/plugins/dsh-direct-download/`，在 `profiles/web/package.json` 的 `dependencies` 写入 `"dsh-direct-download": "file:./plugins/dsh-direct-download"`，并把它加到 `dsh.profile.bundles`，然后在该 profile 目录执行 `pnpm install`，重启 DSH。

## 使用

1. 刷新 DSH 网页（首次安装或更新后必须刷新，客户端脚本按启动版本缓存）
2. 在消息里的文件卡片或文件链接上点「⋯」→ **「直链下载」**
3. 浏览器：由浏览器下载管理器保存；手机 App：由系统 DownloadManager 保存并出现在「下载记录」
4. **编辑消息**：鼠标移到或长按已发送的用户消息，点旁边的铅笔（标题「编辑消息」）→ 修改 → 点「发送」
5. **控制台**：插件管理 → 安装的插件 → `dsh-direct-download` → 打开/关闭「直链下载」「消息编辑」

## 安全设计

- 必须登录 DSH；登录 cookie `SameSite=Strict`，且处理函数显式校验对端身份为 `owner`
- 拒绝 `Sec-Fetch-Site: cross-site`
- 只能下载**当前会话工作区**内的普通文件；越界、隐藏路径、符号链接逃逸返回 403/404
- 默认**不**放行整个飞牛共享父目录（`/vol1/@appshare/Harness`），因为 `.dsh` 数据目录（凭据、会话记录）就在其下
- 强制附件下载 + `nosniff`，不会在 DSH 源内渲染 HTML/SVG
- 只读，无上传/修改/删除能力
- 消息编辑路由同样要求 `owner` + 同源；只能编辑属于某个会话的消息（`messageId` 必须能在源会话的 `message-before` 切割点中命中，否则 409/404），编辑内容只作为文本发给新分支
- 设置文件是 `profiles/web/dsh-direct-download.json`，只影响当前 profile；修改它不需要重启

### 额外允许的根目录（可选）

默认只允许会话工作区。如需允许其他目录，可设置环境变量（`:` 分隔多个路径）：

```bash
DSH_DIRECT_DOWNLOAD_ROOTS=/vol1/@appshare/Harness/工作:/path/to/other
```

不要把它指向 DSH 数据目录（如 `.dsh`）或包含凭据的目录。

## 反向代理

- 本插件自带 `X-Accel-Buffering: no`，nginx 系反代会据此关闭响应缓冲
- Lucky（Go `httputil.ReverseProxy`）默认逐块流式转发；如果在该反代规则的「超时时间」里设了很短的固定总超时，长下载可能被截断，把它调大或清空即可
- 不要在该反代规则上启用响应缓存/内容替换/响应体过滤
- 插件只使用同源相对路径，经过子路径反代时以页面 `document.baseURI` 解析

## 兼容性

- 已在 DSH **0.3.0-rc.4**、**0.4.0-rc.1**、**0.4.0-rc.2** 实测通过
- 直链下载在 0.3.x / 0.4.x 都可用；**消息编辑需要 DSH 0.4.x**（依赖 `conversation.chat.user-actions` 插槽和 `message-before` fork 切割点），在更旧版本中编辑按钮会自动不显示
- Node ≥ 22.18（使用 `node:fs`、`node:path`；不依赖任何 `@deepseek-ai/*` 包，无需构建步骤）
- 仅支持本地工作区；远程 exec-host 工作区不支持（会返回 403）

## 文件结构

```
package.json          DSH bundle 清单（dsh.bundle.patch + dsh.client）
cordis.patch.yml      插入 host 插件条目
lib/index.js          Host 侧路由（流式下载 / 设置 / 编辑）
lib/client.js         Client 侧菜单、编辑按钮与控制台
```

## 开发 / 测试

无构建步骤，`lib/` 下即源码。可以用一个隔离的 profile 验证：

```bash
DSH_HOME=/tmp/dsh-test node <dsh>/node_modules/.bin/dsh web --no-open --port 13090
# 用启动日志里的 token 登录后：
curl -I --get --data-urlencode 'sessionId=<会话id>' \
  --data-urlencode 'path=<工作区文件名>' \
  'http://127.0.0.1:13090/api/direct-download'
```

预期：`200`、`Content-Disposition: attachment`、`Content-Length`、`Accept-Ranges: bytes`；`Range: bytes=0-1023` 返回 `206`；未登录 `401`；工作区外 `403`。

设置与编辑接口（同源、已登录）：

```bash
# 读取/修改开关
curl -b <cookie> http://127.0.0.1:13090/api/dsh-direct-download/settings
curl -b <cookie> -H 'content-type: application/json' \
  -d '{"directDownload":true,"messageEdit":false}' \
  http://127.0.0.1:13090/api/dsh-direct-download/settings

# 编辑一条用户消息（返回新 rewind 子会话 id）
curl -b <cookie> -H 'content-type: application/json' \
  -d '{"sessionId":"session-…","messageId":"…","text":"编辑后的内容"}' \
  http://127.0.0.1:13090/api/dsh-direct-download/edit
```

## 限制与注意

- 下载 URL 的查询参数包含绝对路径，会进入浏览器历史；若 Lucky 开启访问日志也会记录。链接需要 DSH 登录态，不能作为公开分享链接
- 无并发/限速控制（单用户 NAS 场景可接受）
- 直接使用 Node `fs` 读取，不经过 DSH 的 `ctx.fs` 沙箱/观察策略
- 消息编辑依赖 DSH 内部的 `sessionController.forkSession` / `prompt` 与 `workspaceRegistry.archiveSession` 服务；DSH 升级后若这些接口变化，编辑路由会返回 503 并给出原因，直链下载不受影响
- 编辑消息会创建新会话并归档原会话（可在侧边栏「已归档」里找回原会话）；如果源会话还有正在运行的回复，归档时会先停止它

## License

MIT
