# DSH 工具箱（dsh-toolbox）

DeepSeek Harness（DSH）插件，包含六个可分别开关的功能：

> 原名 `dsh-direct-download`，现已更名为 `dsh-toolbox`（DSH 工具箱）。为兼容旧安装和已有设置，内部 HTTP 接口仍保留 `/api/dsh-direct-download/...`、`/api/direct-download`，设置文件仍沿用 `profiles/web/dsh-direct-download.json`。

1. **直链下载**：在 DSH 文件菜单和插件工作区文件管理菜单里增加「直链下载」；文件夹可以选择「文件夹打包下载」，流式打包为 ZIP 后交给浏览器或手机系统下载器。
2. **工作区文件管理**：在右侧栏的引导页里增加「工作区文件管理」标签：文件树、搜索、上传、下载、新建/重命名/删除，并显示 Git 状态标记。
3. **Git**：在右侧栏的引导页里增加「Git」标签：查看更改、暂存/取消暂存、丢弃、提交、提交历史图与差异；支持发现工作区里的多个子仓库并切换。
4. **侧边栏管理**：接管右侧栏的启动页（引导页），点页面上的「管理」可以自行勾选显示/隐藏各插件在侧边栏里的入口（包含 DSH 官方入口与第三方插件入口）。
5. **推理等级滑条**：在模型管理菜单里用一条可拖动的推理等级滑条直接替代官方的「推理等级」行，标题为「推理等级」，只在模型菜单打开时显示；参考 `dsh-codex-effort-slider` 的交互，通过 DSH 官方插槽与模型目录实现。
6. **扩展文件预览**：统一控制插件提供的文件预览与编辑标签；开启时优先用插件打开文件，支持代码语法高亮（预览和编辑）、Markdown/HTML/JSON 预览以及 MP4 等视频播放；关闭后文件交回 DSH 原生预览。

插件管理页里的 **控制台** 可以分别开启/关闭「直链下载」「工作区文件管理」「扩展文件预览」「Git」「侧边栏管理」「推理等级滑条」；设置按 profile 保存在 `profiles/web/dsh-direct-download.json`（兼容保留旧文件名），默认全部开启，修改后立即生效，不需要重启。

**解决什么问题**：DSH 内置的「下载」菜单会先调用 `workspaceFiles.readBytes` 把整个文件读进内存再在浏览器里生成 Blob，默认完整文件上限是 **32 MiB**（另一个 `/api/file` 路由上限 50 MiB），所以 200 MB 左右的 APK、安装包会报：

> 无法保存文件，请检查源文件和目标位置后重试

本插件改为 **认证后的 HTTP 流式下载**（`Content-Disposition: attachment` + `Content-Length` + `Accept-Ranges`），没有 32 MiB 上限，支持断点续传；浏览器走自带下载管理器，Android DSH Web Phone App 的 WebView 会把它交给系统 DownloadManager（写入「下载记录」）。工作区文件管理和 Git 则补上 DSH 右侧栏缺的写入、编辑与源码管理能力。

## 更新说明

最新版本 **0.12.1**：

- 修复代码预览/编辑切换和打开大文件卡顿：
  - 高亮层虚拟化，只渲染可视区域约 160 行；
  - 超过 30000 字符的文件先立即显示纯文本，再异步补充高亮（超过 200000 字符仍不启用）；
  - 预览与编辑共用同一个文本框与高亮层，不再切换 `readOnly`/`caret-color`，避免大文本重排；
  - 小文件打开即同步高亮；预览模式下输入被拦截，仍可选中复制；
- 文件预览和编辑增加语法高亮：基于 DSH 共享的代码高亮器，JSON、JS/TS、HTML、CSS、YAML、Markdown 等常见代码文件在「预览」和「编辑」模式下都会显示语法高亮；
- 「扩展文件预览」改为统一的文件预览/编辑总开关：
  - 开启时插件的文件标签优先于 DSH 原生预览打开文件（文本/代码/视频）；
  - 关闭时注销插件编辑器标签、关闭已打开的文本/视频标签，所有文件改由 DSH 原生预览打开，视频内联流返回 403；
  - 「工作区文件管理」只负责文件树、搜索、上传、新建/重命名/删除等文件管理操作；
- 代码文件现在也提供只读「预览」模式（带语法高亮），默认仍进入带高亮的「编辑」模式；超过 200000 字符的文本会自动退回纯文本显示；
- 文本编辑区改为透明 textarea + 高亮叠层实现，保留原有的保存、刷新、冲突检测（强制覆盖）和 Ctrl/Cmd+S 行为；
- 插件管理页显示的插件说明（`package.json` 的 `description`）由英文改为中文；
- 文件夹右键菜单项「直链下载所有文件」更名为「文件夹打包下载」，功能、开关控制和路由保持不变；
- 工作区文件管理右键菜单新增「直链下载」和「文件夹打包下载」：
  - 文件菜单里的下载项改为「直链下载」（仍走不限制 32 MiB 的流式路由）；
  - 文件夹（含工作区根目录）可一键把目录内所有文件流式打包为 `<文件夹名>.zip` 下载；
  - 文件夹打包跳过隐藏文件、隐藏目录、符号链接和非普通文件，不需要写临时文件、不把文件内容读入内存；
  - 受「直链下载」开关控制，关闭开关后文件菜单和文件夹菜单中的直链下载入口都会隐藏，`archive=1` 路由返回 403；
  - 文件夹打包需要服务器 `PATH` 中有 `zip` 命令（没有时返回 500 并记录日志）。
- 项目正式更名为 **DSH 工具箱（`dsh-toolbox`）**：GitHub 仓库、package 名、插件名、控制台标题和文档同步更新；旧仓库链接会由 GitHub 自动重定向；
- 保持兼容：内部 HTTP 路由 `/api/dsh-direct-download/...`、`/api/direct-download` 和设置文件 `profiles/web/dsh-direct-download.json` 不改名，已有开关与偏好（侧边栏顺序、隐藏入口、推理等级滑条等）自动沿用；
- 安装命令改为 `dsh plugin --profile web add github:wwpanni/dsh-toolbox`，已有 profile 需要重新安装到新包名；
- 新增独立开关 **「扩展文件预览」**（`extendedPreview`，默认开启）：控制 MP4 等 DSH 原生不支持的文件在本插件标签页内预览；关闭后这些文件交回 DSH 原生预览并关闭已打开的视频标签，后续其他不兼容格式也会归入这个开关；
- 工作区文件管理支持视频内嵌播放：点击 `.mp4` / `.m4v` / `.webm` / `.mov` / `.ogv` 文件会在插件标签页内用 HTML5 播放器打开，支持进度拖动、音量与全屏；视频通过带 Range 的 `inline=1` 流式路由播放；
- 修复单档位或不支持调节的模型显示空滑条的问题：模型少于两个推理档位时不再显示滑条，也不隐藏官方「推理等级」行，恢复 DSH 原生模型菜单；
- 推理等级滑条新增接近参考视频的拖动粒子特效：填充内星点闪烁并轻微漂移，滑钮周围有紫色光晕与飘动星尘；低档无粒子，档位越高越密集，最高档最亮并保留斜向扫光；
- 修复拖动推理等级时「智能体团队协作」等模型菜单选项闪一下的问题：提交档位期间官方菜单会短暂禁用选项，现在滑条替代模式下选项保持正常亮度（仍保持禁用防止误点）；
- 修复拖动松手后档位文字和滑条闪一下的问题：提交档位期间不再在文字后加省略号，也不再让轨道临时变半透明；
- 推理等级滑条拉到最高档（Max）时增加**流光特效**：一条斜向高光带循环扫过滑条填充，并带紫色柔光和滑钮光晕（参考 `dsh-codex-effort-slider`）；系统开启「减少动态效果」时关闭扫光；
- 修复轨道首尾刻度白条露在滑钮外的问题：刻度改为与滑钮中心对齐并绘制在滑钮下层，首尾和中间刻度都会被滑钮完整盖住；
- **推理等级滑条**（开关 `effortSlider`，默认开启）开启后会直接替代模型管理菜单中的官方「推理等级」行，标题也显示为「推理等级」，不再同时出现两行；只在打开模型菜单时出现，关闭菜单即移除；
- 滑条颜色填充只延伸到滑钮中心，不再越过滑钮；松手切换到对应推理档位，支持键盘方向键 / Home / End，关闭开关后恢复 DSH 原生模型菜单；
- Git 标签默认选择当前会话对应的项目仓库（按会话近期工具调用/消息中的仓库路径或名称推断，可手动切换）；
- 侧边栏入口管理支持 ↑ / ↓ 手动排序，顺序保存在 profile 设置 `sidebarEntryOrder`；
- 功能名统一为「工作区文件管理」；
- 文件按格式预览：Markdown 渲染、HTML 沙盒预览、JSON 格式化预览，并可切换编辑；
- 侧边栏管理支持显示/隐藏入口与手动排序，入口图标已补全。

完整的历史版本记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 功能

### 直链下载

- 文件「⋯」菜单新增「直链下载」，原有「下载」保持不变
- 工作区文件管理菜单里的「直链下载」同样使用流式路由；文件夹菜单的「文件夹打包下载」会生成 `<文件夹名>.zip` 流式 ZIP（跳过隐藏文件/目录与符号链接）
- 流式传输（256 KiB 分块 + 背压），不把大文件读进 Node/WebView 内存
- 支持 HTTP `Range`（206 Partial Content）断点续传
- 文件名 UTF-8（`filename*=UTF-8''…`）与 ASCII 回退
- 只读、仅 `GET`/`HEAD`

### 工作区文件管理（右侧栏标签）

- 文件树以当前会话的工作目录为根，按目录懒加载，可切换显示隐藏文件；每个目录/文件旁显示 Git 状态标记（未跟踪 / 新增 / 修改 / 删除 / 冲突 / 重命名）
- 点击目录展开；「扩展文件预览」开关开启时，点击文本/代码/视频文件优先用插件的 `dd-editor` 标签打开（优先于 DSH 原生预览）：
  - `.md` / `.markdown` / `.mdx` 默认按 Markdown 渲染（标题、列表、代码块、表格、脚注、本地图片等）
  - `.html` / `.htm` 默认在隔离的沙盒 iframe 中预览
  - `.json` 默认格式化后高亮预览
  - 其他代码文件默认进入带语法高亮的编辑模式，也可切到「预览」查看只读高亮预览
  - 以上格式都可在标签顶部切换 **「预览」/「编辑」**，编辑模式同样显示语法高亮并可保存；图片、PDF 等继续交给 DSH 原生预览
  - 语法高亮复用 DSH 共享的代码高亮器，支持 JSON、JS/TS、HTML/XML、CSS、YAML、Markdown、Shell 等常见语言；高亮层只渲染可视区域，超过 30000 字符时先显示纯文本再异步高亮，超过 200000 字符自动退回纯文本显示
- `.mp4` / `.m4v` / `.webm` / `.mov` / `.ogv` 视频在本插件标签页内直接播放（HTML5 `<video>`，带进度条、音量、全屏），通过 `inline=1` 流式路由支持 Range 进度拖动；浏览器无法解码时提示下载后用系统播放器打开
- 所有预览、编辑和视频播放都由「扩展文件预览」开关统一控制：开启时插件标签优先接管文件打开；关闭后插件不再接管，文件改由 DSH 原生预览打开（`inline=1` 视频流返回 403）
- 文件/文件夹菜单提供「直链下载」/「文件夹打包下载」，受「直链下载」开关控制；关闭开关后入口隐藏，`/api/direct-download`（含 `archive=1`）返回 403
- 搜索文件（文件名或相对路径，最多返回 300 条，结果可截断）
- 新建文件、新建文件夹、重命名、删除（UI 确认，永久删除，不进回收站）
- 上传：工具栏或拖拽多个文件到根目录/目录行；服务端流式写入临时文件后原子改名，单文件上限 8 GiB
- 下载：单个文件走「直链下载」路由（没有 32 MiB 限制）
- 文本编辑：最多读取 2 MiB 文本；保存时按读取时的 `mtime` 做冲突检测，文件被外部修改则提示，可「强制覆盖」；保存为临时文件 + 原子改名，保留原文件权限
- 除视频外，其他二进制文件或超过 2 MiB 的文本只提供下载，不在编辑器里打开

### Git（右侧栏标签）

- 当前会话工作区本身是 Git 仓库时直接使用它；如果工作区只是仓库容器（根目录不是仓库），自动发现最多 4 层内的子仓库（最多 50 个），并**默认选中当前会话对应的项目仓库**：优先取会话最近工具调用/消息里出现过的仓库路径，其次按近期对话中提到的仓库名匹配，仍无法判断时才回退到第一个子仓库；顶部始终提供仓库切换下拉框，手动切换后本次打开的 Git 标签会保持该选择
- 页面参考 `dsh-better-sidebar` 的 Git 标签布局：
  - 顶部可折叠 **「更改」** 区块：提交信息输入框（`Ctrl/Cmd+Enter` 提交，也可点「提交」）、按「冲突更改 / 暂存的更改 / 更改（含未跟踪）」分组的目录树（文件夹单链自动折叠）、文件类型图标、状态字母与 `+/-` 行数、组头数量与增删汇总
  - 文件行悬停/触摸时提供打开文件、暂存或取消暂存、丢弃更改操作；组头提供全部暂存 / 全部取消暂存
  - 中间 **「提交图」** 区块：多泳道提交图、分支/标签引用徽章、提交标题（最多 80 条，暂不分页）、可切换「自动」刷新
  - 底部固定 **分支状态栏**：当前分支名与 `*`（未暂存）/ `+`（已暂存）/ `!`（冲突）标记、上游与领先/落后计数
  - 选中更改文件或提交后，底部出现可拖动调整高度的预览面板：文件只显示「差异」；提交可切换 **「提交详情 / 内容 / 差异」**；提交详情展示标题、作者、时间、完整哈希与复制、父提交、引用徽章、文件列表与增删统计
- 非 Git 仓库时提供「初始化 Git 仓库」（在会话工作目录执行 `git init`）
- 当前不支持在界面里 push/pull、切换分支、rebase/revert/cherry-pick 或生成 AI 提交信息；可使用各自终端或 `git.*` 接口扩展

### 推理等级滑条（模型管理菜单）

- 只在打开输入框上方的 **模型管理菜单** 时显示，并**直接替代官方的「推理等级」行**：滑条位于「模型」行之后、「Agent teamwork」之前，标题显示为「推理等级」；关闭菜单后组件随插槽卸载，其他页面和输入框区域都不会出现
- 仅当模型提供**至少两个推理档位**时才显示并替代官方行；只有一个档位或不支持推理等级调节的模型不显示滑条，保持 DSH 原生模型菜单
- 滑条颜色填充只延伸到滑钮中心，滑钮右侧不会出现多余的色块；刻度位于滑钮下层并与滑钮中心对齐，滑钮停在首尾或中间刻度时都会盖住对应的白条；档位名称仍显示在轨道下方
- 拖动粒子特效（参考最新提供的拖动视频）：填充内星点持续闪烁并轻微漂移，滑钮周围有紫色光晕和飘动星尘；最低档不显示粒子，中间档（如 `High`）开始出现，最高档（如 `Max`）最密集最亮
- 拉到最高档（如 `Max`）时叠加流光特效：斜向高光带在填充区域内循环扫过，轨道带紫色柔光、滑钮带光晕；离开最高档立即停止，系统开启「减少动态效果」时关闭扫光和粒子动画
- 档位与名称来自当前会话的官方模型目录（例如 `Low` / `High` / `Max`），当前档位与官方模型菜单保持同步
- 拖动时实时预览目标档位，松手后通过官方 ModelDirectory 的 `select` 切换到该档位；写入失败会在滑条下方显示错误并触发模型菜单的错误提示
- 支持键盘：`←` / `→`（或 `↑` / `↓`）切换档位，`Home` / `End` 跳到最低 / 最高档
- 当前会话处于锁定或忙碌状态时不可拖动，与官方模型菜单的限制一致
- 开关保存在 profile 设置 `effortSlider`（默认 `true`）；关闭后恢复 DSH 原生「推理等级」行与模型菜单
- 通过 DSH 官方插槽 `conversation.input.model.options` 与 `ctx.modelDirectories` 渲染和读写档位；仅在模型菜单打开、开关开启时，对当前菜单临时隐藏官方「推理等级」行并调整滑条位置，菜单关闭或开关关闭时恢复，不做全局 DOM 查找

### 侧边栏管理（右侧栏启动页）

- 右侧栏启动页（`Start`/引导页）由本插件接管，列出所有已注册的侧边栏入口（DSH 官方的「工作区文件」「上下文」「新建终端」等，以及本插件和第三方插件的入口）
- 启动页右上角有「管理」按钮：打开弹窗后可逐个勾选入口是否显示，并用每行的 ↑ / ↓ 按钮手动调整入口顺序；隐藏的入口立即从启动页消失，可用「全部显示」一键恢复
- 可管理入口列表会随插件加载/卸载实时更新；每个入口带对应的图标、标题和说明
- 显示/隐藏偏好保存在 profile 设置 `hiddenSidebarEntries`（`kind:entryId` 数组），自定义顺序保存在 `sidebarEntryOrder`（`kind:entryId` 数组，未记录的新入口排在末尾），跨页面刷新、手机与桌面共用同一 profile 设置
- 入口被隐藏只影响启动页的显示，已打开的标签页、标签栏「＋」或其他命令入口不受影响
- 关闭「侧边栏管理」开关后，恢复 DSH 原生启动页（原生「更多工具」等原有内容回来）

### 控制台

- DSH 插件管理 → 打开 `dsh-toolbox`（DSH 工具箱）页面，六个开关分别控制「直链下载」「工作区文件管理」「扩展文件预览」「Git」「侧边栏管理」「推理等级滑条」
- 关闭「直链下载」：DSH 文件菜单和插件文件管理菜单里的直链下载入口立即消失，`/api/direct-download`（含 `archive=1`）返回 403
- 关闭「工作区文件管理」：右侧栏的「工作区文件管理」引导卡片与标签立即消失，`fs.*` 接口与上传路由返回 403；已打开的文件管理标签会尽量关闭（不影响「扩展文件预览」）
- 关闭「扩展文件预览」：注销插件的文件编辑器标签，关闭已打开的文本/代码/视频标签，文件全部交回 DSH 原生预览，`inline=1` 视频流返回 403；不影响工作区文件管理
- 关闭「Git」：右侧栏的「Git」引导卡片与标签立即消失，`git.*` 接口返回 403；已打开的「Git」标签会尽量关闭
- 关闭「侧边栏管理」：注销启动页接管，恢复 DSH 原生启动页
- 关闭「推理等级滑条」：模型菜单里立即不再渲染滑条，恢复 DSH 原生模型菜单
- 修改写入 `profiles/web/dsh-direct-download.json`（兼容旧文件名），只影响当前 profile；读取失败时默认全部开启

## 工作原理

- **Host 侧**
  - `GET|HEAD /api/direct-download?sessionId=…&path=…`：流式下载；加 `inline=1` 时改为内联响应（用于视频播放，受 `extendedPreview` 开关控制）；路径为文件夹且加 `archive=1` 时流式输出 `<文件夹名>.zip`（受 `directDownload` 开关控制）
    - `auth: 'required'`，只接受已登录的 DSH `owner` 会话（未登录返回 401/302）
    - 用 `ctx.get('workspaceFiles').scopeOf(sessionId)` 取当前会话的工作区根目录（兼容 0.3.x 的 `workspaceRoot` 与 0.4.x 的 `roots[{host, rootDir}]`），再加上当前会话实际工作目录
    - `realpath` 后确认文件位于授权根目录内，拒绝隐藏路径（`.xxx` 文件/目录）和隐藏文件
    - `O_NOFOLLOW` 打开文件，基于打开的 fd 做 stat 与流式读取
    - 响应带 `Content-Disposition: attachment`（`inline=1` 时为 `inline`）、按扩展名设置的 `Content-Type`（视频为 `video/mp4` / `video/webm` 等）、`X-Content-Type-Options: nosniff`、`X-Accel-Buffering: no`
  - `GET|HEAD|POST /api/dsh-direct-download/settings`：读写 `directDownload` / `sidebarFiles` / `extendedPreview` / `sidebarGit` / `sidebarManager` / `hiddenSidebarEntries` / `sidebarEntryOrder` / `effortSlider`
  - `POST /api/dsh-direct-download/api/<method>`：文件与 Git 的 JSON 接口，方法包括
    - `session.root`
    - `fs.list` / `fs.read` / `fs.write` / `fs.mkdir` / `fs.createFile` / `fs.rename` / `fs.remove` / `fs.search`
    - `git.status` / `git.diff` / `git.log` / `git.commit-diff` / `git.commit-info` / `git.stage` / `git.unstage` / `git.discard` / `git.commit` / `git.init` / `git.branches` / `git.checkout` / `git.repositories`
    - 所有文件操作把路径限制在当前会话的工作目录内（`realpath` 校验父目录，拒绝符号链接逃逸）；写入使用同目录临时文件 + `rename`；Git 命令通过系统 `git` 以 argv 数组执行，路径使用 `--literal-pathspecs` / `--`，修订使用 `--end-of-options`，不经过 shell
  - `POST /api/dsh-direct-download/upload?sessionId=…&dir=…&relativePath=…`：原始字节流上传，写临时文件后 `rename`，单文件上限 8 GiB；同样受 `sidebarFiles` 开关控制
- **Client 侧**
  - 直链下载：向 `contextMenus` 注册 `target: 'file'` 的「直链下载」，隐藏 iframe 触发
  - 工作区文件管理 / Git：通过 DSH 的 `ctx.sidebarRightTabs` 注册两个页面标签（`dd-files`、`dd-git`），通过 `sidebar.right.pane.tab` 插槽绘制内容，并在右侧栏引导页注册「工作区文件管理」「Git」入口卡片
  - 文件预览/编辑与视频：通过扩展优先级注册 `dd-editor` 标签类型（`priority: 'extension'`，高于原生预览的 `fallback`），`patterns` 为 `dsh-resource://file/**`；仅在 `extendedPreview` 开关开启时注册并抢占文件打开。文本按扩展名决定默认视图：Markdown 用 `MarkdownText` 渲染，HTML 用沙盒 iframe 预览，JSON 格式化后高亮预览，其余代码文件默认编辑并可通过「预览」查看只读高亮；高亮使用 DSH 共享的 `languageForPath` + `useCodeHighlighter`（Shiki），预览/编辑共用透明 textarea + 虚拟化高亮层（只渲染可视约 160 行），大文件先纯文本后异步高亮；视频用 HTML5 `<video>` 直接播放 `inline=1` 流式地址；关闭 `extendedPreview` 时注销该标签并关闭已打开的编辑器/视频标签，文件交由原生预览
  - 标签注册跟随开关动态增删：关闭功能时注销对应标签类型、插槽内容和引导卡片，并关闭当前屏幕上该类型的已打开标签
  - 侧边栏管理：通过 `sidebar.right.tab.guide` chain 插槽接管启动页，用 `ctx.sidebarRightTabs.guide()` 读取所有已注册入口，按 `sidebarEntryOrder` 排序、按 `hiddenSidebarEntries` 过滤卡片；卡片点击仍通过 `tab.actions.openTab(..., { replaceTab: true })` + `close()` 打开，与原生启动页一致
  - 推理等级滑条：向 `conversation.input.model.options` 插槽注册，因此只在模型管理菜单打开时挂载；通过 `ctx.modelDirectories.directoryFor(sessionId)` 读取会话模型目录并订阅变化，拖动松手后调用 `directory.select({ provider, model, reasoningEffort })` 写入；开关开启且菜单打开时，在组件布局阶段隐藏同一菜单中的官方「推理等级」行并把滑条排到「模型」行之后，卸载时恢复全部样式；开关关闭时组件直接返回空
  - 设置由 Client 缓存并订阅：控制台保存后立即重新注册/注销标签，不需要刷新页面
  - Git 提交图布局算法改编自 `dsh-better-sidebar`（MIT，Copyright (c) 2026 dsh-external），详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)

## 安装

来源：<https://github.com/wwpanni/dsh-toolbox>

### 方式 1：按 GitHub 仓库安装（推荐，重装后一条命令）

```bash
dsh plugin --profile web add github:wwpanni/dsh-toolbox
```

或使用 HTTPS 仓库地址：

```bash
dsh plugin --profile web add git+https://github.com/wwpanni/dsh-toolbox.git
```

安装后 **重启 DSH**（或在管理面板里重启），然后刷新网页。插件管理器会把 `dsh-toolbox` 自动加入 `dsh.profile.bundles`。

### 方式 2：本地目录安装

```bash
git clone https://github.com/wwpanni/dsh-toolbox
dsh plugin --profile web add ./dsh-toolbox
```

也可以把目录放进 `profiles/web/plugins/dsh-toolbox/`，在 `profiles/web/package.json` 的 `dependencies` 写入 `"dsh-toolbox": "file:./plugins/dsh-toolbox"`，并把它加到 `dsh.profile.bundles`，然后在该 profile 目录执行 `pnpm install`，重启 DSH。

### 运行要求

- DSH `>= 0.4.0-rc.1 < 0.5.0-0`（右侧栏 `sidebarRightTabs` / `sidebarRight` 接口需要 0.4.x）
- Node.js `>= 22.18`
- Git 标签需要服务器 `PATH` 中有 `git`；没有 `git` 时直链下载和工作区文件管理仍可用，Git 标签会显示错误
- 文件夹「文件夹打包下载」需要服务器 `PATH` 中有 `zip` 命令；没有 `zip` 时单文件直链下载仍可用，文件夹打包会报错

## 使用

1. 刷新 DSH 网页（首次安装或更新后必须刷新，客户端脚本按启动版本缓存）
2. 在消息里的文件卡片或文件链接上点「⋯」→ **「直链下载」**
3. 右侧栏：点会话右上角的展开按钮（Open right sidebar）→ 引导页里点 **「工作区文件管理」** 或 **「Git」**
   - 引导页也可以从右侧栏标签条上的「＋」（New tab）打开
   - 工作区文件管理：展开目录、右键行打开菜单（新建/上传/重命名/删除/下载/刷新）；点击文件按格式打开（Markdown 渲染预览、HTML 沙盒预览、JSON 格式化预览，均可切到「编辑」）；编辑时 `Ctrl/Cmd+S` 保存
   - Git：在「更改」里点文件查看差异，行尾 `＋`/`−`/`↩` 分别是暂存/取消暂存/丢弃；在提交框输入信息后点「提交」；「历史」里点提交看差异
4. **控制台**：插件管理 → 安装的插件 → `dsh-toolbox` → 打开/关闭「直链下载」「工作区文件管理」「Git」

## 安全设计

- 必须登录 DSH；登录 cookie `SameSite=Strict`，且所有路由处理函数显式校验对端身份为 `owner`
- 拒绝 `Sec-Fetch-Site: cross-site`
- 直链下载只能下载**当前会话工作区**（及其工作目录）内的普通文件；越界、隐藏路径、符号链接逃逸返回 403/404
- 工作区文件管理接口的所有路径都限制在当前会话的工作目录内；`fs.list` / `fs.read` 做 `realpath` 逃逸检查，写入/创建拒绝符号链接目标，删除/重命名对符号链接本身操作而不跟随
- 工作区文件管理可以在当前工作区内显示/编辑隐藏文件（由界面开关控制）；直链下载路由仍拒绝 `.xxx` 隐藏路径
- 上传先写同目录唯一临时文件再 `rename`，失败/超限会清理临时文件；单文件上限 8 GiB
- 文本保存写入同目录临时文件后原子替换；`baseMtimeMs` 冲突检测避免覆盖外部修改（可显式强制覆盖）
- Git 命令只使用系统 `git` 二进制，参数为 argv 数组，不经过 shell；路径参数使用 `--literal-pathspecs` 与 `--`，修订/分支参数使用 `--end-of-options`；丢弃更改和删除文件前有明确确认
- 只读/修改范围：没有上传/修改工作区以外文件的接口；没有 push/pull、删除仓库或改写历史的接口
- 设置文件是 `profiles/web/dsh-direct-download.json`，只影响当前 profile；修改它不需要重启

### 额外允许的下载根目录（可选）

默认只允许会话工作区。如需允许其他目录用于「直链下载」，可设置环境变量（`:` 分隔多个路径）：

```bash
DSH_DIRECT_DOWNLOAD_ROOTS=/vol1/@appshare/Harness/工作:/path/to/other
```

不要把它指向 DSH 数据目录（如 `.dsh`）或包含凭据的目录。该环境变量只影响直链下载路由，不影响工作区文件管理/Git 的工作区限制。

## 反向代理

- 本插件自带 `X-Accel-Buffering: no`，nginx 系反代会据此关闭响应缓冲
- Lucky（Go `httputil.ReverseProxy`）默认逐块流式转发；如果在该反代规则的「超时时间」里设了很短的固定总超时，长下载可能被截断，把它调大或清空即可
- 不要在该反代规则上启用响应缓存/内容替换/响应体过滤
- 插件只使用同源相对路径，经过子路径反代时以页面 `document.baseURI` 解析

## 兼容性

- 开发/验证于 DSH **0.4.0-rc.2**
- 右侧栏工作区文件管理与 Git 需要 DSH `0.4.0-rc.1+`（`sidebarRightTabs` / `sidebarRight` / `sidebar.right.pane.tab` 插槽）；更老的 DSH 版本整个插件不会安装或被版本检查拒绝（见 `engines.dsh`）
- Node ≥ 22.18；无需构建步骤，`lib/` 下即源码
- 仅支持本地工作区；远程 exec-host 工作区不支持（当前会话工作目录必须是本地可访问路径）

## 文件结构

```
package.json          DSH bundle 清单（dsh.bundle.patch + dsh.client + engines）
cordis.patch.yml      插入 host 插件条目
lib/index.js          Host 侧入口：流式下载 / 设置 / 路由注册
lib/sidebar-api.js    Host 侧工作区文件管理与上传接口、仓库发现与选择
lib/git.js            Host 侧 Git 命令封装与输出解析
lib/client.js         Client 侧：直链菜单、工作区文件管理标签、文本编辑标签、Git 标签、控制台
THIRD_PARTY_NOTICES.md  参考实现的 MIT 许可声明
```

## 开发 / 测试

无构建步骤，`lib/` 下即源码。可以用一个隔离的 profile 启动：

```bash
DSH_HOME=/tmp/dsh-test node <dsh>/node_modules/.bin/dsh web --no-open --port 13090
```

直链下载接口（用启动日志里的 launch token 换 cookie 后）：

```bash
curl -I --get --data-urlencode 'sessionId=<会话id>' \
  --data-urlencode 'path=<工作区文件名>' \
  'http://127.0.0.1:13090/api/direct-download'
```

预期：`200`、`Content-Disposition: attachment`、`Content-Length`、`Accept-Ranges: bytes`；`Range: bytes=0-1023` 返回 `206`；未登录 `401`；工作区外 `403`。

设置接口（同源、已登录）：

```bash
# 读取/修改开关
curl -b <cookie> http://127.0.0.1:13090/api/dsh-direct-download/settings
curl -b <cookie> -H 'content-type: application/json' \
  -d '{"directDownload":true,"sidebarFiles":true,"extendedPreview":true,"sidebarGit":false,"sidebarManager":true,"hiddenSidebarEntries":["files:workspace"],"sidebarEntryOrder":["dd-files:files","dd-git:git","files:workspace"],"effortSlider":true}' \
  http://127.0.0.1:13090/api/dsh-direct-download/settings
```

文件 / Git JSON 接口示例：

```bash
# 当前会话工作目录与仓库探测结果
curl -b <cookie> -H 'content-type: application/json' \
  -d '{"sessionId":"session-…"}' \
  http://127.0.0.1:13090/api/dsh-direct-download/api/session.root

curl -b <cookie> -H 'content-type: application/json' \
  -d '{"sessionId":"session-…"}' \
  http://127.0.0.1:13090/api/dsh-direct-download/api/git.status

# 列出目录
curl -b <cookie> -H 'content-type: application/json' \
  -d '{"sessionId":"session-…","path":"/绝对/工作区/路径"}' \
  http://127.0.0.1:13090/api/dsh-direct-download/api/fs.list
```

上传接口：

```bash
curl -b <cookie> -X POST \
  --data-binary @local-file.txt \
  'http://127.0.0.1:13090/api/dsh-direct-download/upload?sessionId=session-…&dir=<工作目录>&relativePath=sub/file.txt'
```

## 限制与注意

- 下载 URL 的查询参数包含绝对路径，会进入浏览器历史；若 Lucky 开启访问日志也会记录。链接需要 DSH 登录态，不能作为公开分享链接
- 无并发/限速控制（单用户 NAS 场景可接受）
- 直链下载直接使用 Node `fs` 读取，不经过 DSH 的 `ctx.fs` 沙箱/观察策略
- 工作区文件管理的搜索是插件自己的有界遍历（最多访问 3 万项、深度 24 层、返回 300 条），不是 ripgrep；大仓库搜索可能不如原生搜索快
- 工作区文件管理暂不支持文件夹上传选择器、多选打包 zip 下载、权限/属主修改或回收站；删除是永久的
- 文件夹打包下载会跳过隐藏文件/隐藏目录、符号链接和非普通文件（文件名含换行符的条目也会跳过）；空目录会在 ZIP 中保留为空目录条目
- 编辑模式是带语法高亮叠层的 textarea，不是完整 IDE：没有自动补全、多光标、代码折叠等；超过 30000 字符时先显示纯文本并异步补高亮，超过 200000 字符时关闭高亮退回纯文本；Markdown/HTML/JSON 的预览是只读的，编辑需切到「编辑」模式保存；超过 2 MiB 的文本只能下载查看
- 视频内嵌播放依赖浏览器/WebView 支持的编码：常见 H.264/AAC 的 MP4 可播放，MKV、部分 HEVC 或专有编码可能无法解码；无法播放时可点「下载」用系统播放器打开
- Markdown 预览复用 DSH 的 `MarkdownText`，本地相对图片路径通过 `/api/file` 读取；如果文件过大或含不支持的语法，会退回纯文本显示或由 DSH 原生预览处理
- HTML 预览使用 `sandbox="allow-scripts"` 的 iframe（无同源权限），脚本不会访问 DSH 页面；预览与编辑切换不会自动保存，仍需点「保存」
- 文件树、搜索和 Git 状态按标签生命周期保留；刷新网页后回到根目录折叠状态
- Git 标签暂不支持界面里的 push/pull、切换分支（Host 接口已提供 `git.branches` / `git.checkout` 供后续扩展）、rebase/revert/cherry-pick、AI 提交信息、分页提交历史（固定 60 条）或 Git blame
- Git 历史图最多支持一次 60 条提交；每仓库状态最多 5000 条变更；未提交更改统计中一次变更路径超过 2000 条时省略行数统计
- 提交使用服务器上的 Git 全局身份（不会修改 `user.name` / `user.email`）；未配置身份时提交会报 Git 错误
- 工作区是仓库容器时，发现子仓库最多 4 层、最多 50 个；不会发现子模块内部的仓库链接
- 大量文件/大仓库下的目录列表每次最多 5000 项（超出会返回截断标记，界面暂未提示截断）
- 右侧栏的「工作区文件管理」「Git」标签依赖 DSH 0.4.x 的 `sidebarRightTabs` / `sidebarRight` 接口，DSH 升级后若这些接口变化，标签会停止注册（直链下载不受影响）
- 插件卸载/停用时，本插件打开的文本编辑标签会随类型注销而无法显示，需关闭后重新打开（文件本身不受影响）
- 侧边栏管理通过接管 `sidebar.right.tab.guide` 实现；如果同时安装并启用其他也接管该启动页的插件，只会有一个接管者渲染启动页
- `hiddenSidebarEntries` 与 `sidebarEntryOrder` 最多保存 200 项、每项最长 300 字符；被隐藏的入口在对应插件卸载后残留的 key 不影响其他入口；顺序里已不存在于入口列表的 key 会被忽略

## License

MIT。第三方参考实现声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
