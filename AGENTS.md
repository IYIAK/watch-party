# 项目约定（一起看 · 视频同步）

## 功能改动：先本地预览，用户确认后再发布

- 收到「改功能 / 修 bug / 调界面」类请求时，默认交付到**本地预览**为止：改源码、补测试并跑 `npm test`，再构建出可安装的本地版本，给用户一个本地预览链接，并说明改了什么、怎么验证。
- **在用户明确回复「OK / 没问题了 / 可以发布 / 上线吧」之前，不 git commit、不 git push、不部署线上、不更新 `.workbuddy/last-release.json`。**
- 用户确认后，按下方「发布 = 部署 + GitHub 同步」执行 `npm run release`（包含 commit + push），不需要再问第二次。
- 用户明确说「只部署，不提交/不推送」时听用户的，并在回复里说明源码尚未同步 GitHub。
- 纯文档 / 规则修订：除非用户当次要求发布，否则同样只改本地文件，不提交、不推送。

### 本地预览怎么做

1. 运行 `node site/build.mjs`（构建 `site/dist/`，把 `site/config.json` 中的本机真实配置注入脚本），再运行 `node .workbuddy/make-local-install.cjs` 生成 `.workbuddy/local-install/`。
2. 用 `node .workbuddy/serve-local-install.cjs 8812` 常驻提供，给用户的链接是 **`http://127.0.0.1:8812/index.html`**。
3. 安装页的「安装 vX.Y.Z」指向 `watch-party.local.user.js`，它已把 `@updateURL` / `@downloadURL` 改为 `http://127.0.0.1:8812/watch-party.user.js`，试用时不会被线上版本覆盖；后端仍连线上。
4. 预览阶段可以先不升 `@version`（发布前必须升，否则版本闸门拒绝）；预览产物都在 `.gitignore` 覆盖的目录里，不会进入提交。
5. 用户确认并发布后，停掉预览服务，并提醒用户：预览版更新地址指向本机，正式版请从线上安装页重装 / 更新。

> `make-local-install.cjs` 与 `serve-local-install.cjs` 是本机私有工具（位于不入库的 `.workbuddy/`）。如果换端口，要同步调整本地脚本里的更新地址；给用户的链接必须是本机的 `127.0.0.1` 地址。

## 发布 = 部署 + GitHub 同步

- **“发布 / 上线”（以及用户在预览后回复「OK / 没问题了 / 可以发布」）包含 git commit 和 git push，不需要再次询问用户。** 功能改动仍要先过上面的本地预览确认，不能跳过。
  不要再把“已部署”当成“已同步”；Cloudflare / 自建服务器上线不算结束，源码进 GitHub 才算结束。
  唯一例外：用户明确说“只部署，不提交/不推送”时听用户的，并在回复里说明源码尚未同步。
- **正常发版只跑 `npm run release`**（`scripts/release.mjs`），不要绕过它单独调用 wrangler 或 ssh 部署。
  流程：构建 → 测试 → 版本闸门 → 本地 commit → 部署静态页 → 后端指纹变了才同步自建服务器 → 逐字节核对线上 → `git push origin main` → 汇报 GitHub commit。
- **`AGENTS.md`、源码、测试、脚本、文档、站点源文件都要随对应发布提交。** 一个版本至少一条独立 commit，信息用 `release: vX.Y.Z`；不要积攒多个版本后合成一条，也不要 amend 或 force-push 已推送的历史。
  多个互不相关的大功能可以分多次提交，但每次发布前**项目源码**必须是干净的工作区（临时探测文件和私有配置本来就该被忽略）。
- **私有文件永远不入库**：`worker/wrangler.toml`、`site/wrangler.toml`、`site/wrangler.home.toml`、`site/config.json`、`HANDOFF.md`、`.workbuddy/`、`server/data/`、`server/node_modules/`、构建产物（`site/dist/`、`.wrangler/`）、SSH 私钥（`../1.pem`）、临时探测目录与笔记（`_probe-*`、`_notes-*.txt`）。
  真实域名/IP/密钥/令牌只可留在这些本地位置；源码、文档和提交信息里用占位地址。
  `.gitignore` 不是保险箱：若发现私有文件被 `git add -f` 或历史提交带进索引，停止自动提交并处理。
- **提交前自动检查**：只在 `main` 分支自动提交/推送；私有/本地产物被跟踪或不再被忽略、暂存区里混入源码范围外的文件时，脚本会中止并提示处理。探测文件和笔记不参与暂存。不要删除或重置用户文件来绕过检查。
- **提交与推送的时机**：部署前先把源码提交到本地（失败部署时保留本地提交，不丢改动）；只有线上核对通过后才推送。推送后用远端 ref 核对 GitHub 确实指向本地 HEAD；推送失败时本地提交保留，重跑发版会补推。
- **汇报模板**：`已发布 vX.Y.Z · commit <短 SHA> · origin/main 已同步 · 线上 N 个地址逐字节一致`。任何一项没做到都要明说，不能笼统说“已发布”。
- 已发布的脚本内容变了却 `@version` 没递增时，版本闸门会拒绝，不提交也不部署，应先让用户确认新版本号。若脚本产物完全没变（例如只改了文档、测试或发版脚本），重跑 `npm run release` 只会提交并推送这些源码改动，不会重复部署。
- **测试**：`npm test` 全量必须通过；脚本流程改动要补 `tests/release-sync.test.js` 一类测试，可在临时 Git 仓库里模拟提交与推送，不接触真实远端。
- 发版/提交细节以 `HANDOFF.md` 的本机事实为准（不入库）；若文档与本约定冲突，以本约定中的 Git 同步要求为准并修正文档。

## 工程约定（从 HANDOFF 提炼的稳定要点）

### 模块地图

- `userscript/watch-party.user.js`：整个前端（单文件）。主要闭包：`storage`、`diagLog`、`settings`、`syncOwner`（跨标签页同步权记录）、`navigationClaim`、`syncEngine`（上报 / 拉取 / 跟随）、`panelUi`（面板渲染）等。
- `worker/src/room-service.js`：房间核心逻辑（创建 / 加入 / 离开 / 上报 / 心跳 / 移除），`routes.js` 是 Worker 与 Node 共用的路由表，`worker/src/index.js` 是 Worker 入口。
- `server/src/`：自建 Node 服务。`app.js` 复用 `routes.js` + `room-service.js`，`sqlite-d1.js` 把 better-sqlite3 包成 D1 接口，`room-hub.js` 是长轮询等待队列，`main.js` 是入口（限流、过期清扫、`/health`）。
- `site/build.mjs`：一次构建产出首页、教程页、更新日志和两份字节相同的脚本；源码里用 `{{...}}` 占位符和示例域名（`your-worker.example.workers.dev` / `your-site.example.com`），真实域名 / IP 只在构建时从 `site/config.json` 注入，产物在 `site/dist/`（不入库）。
- `tests/`：纯函数镜像 + 从真实源码切片执行的探针测试；`fixtures/panel-preview.html` 是面板预览夹具。

### 同步与界面不变量（改相关代码前先看）

- **只有用户明确选择的标签页能上报或控制播放器**：`syncOwner` 记录在共享存储里，其他同成员标签页只观察、不自动抢占；复制出来的标签页要先通过 `confirmTabIdentity` 校验并在失败时让出同步。
- **在场 ≠ 同步中**：`/rooms/:id/ping` 只刷新 `updated_at`；`state_json.syncedAt` 由服务端在 `updateState` 时盖章。`presenceAgeSec` 与 `playbackAgeSec` 不可混用；在场窗口只有一个 `presenceWindowMs`（90s），不要再加第二个同步窗口。
- **长轮询只给正在同步的成员**：`canLongPoll(room)` 必须同时满足 `CONFIG.useLongPoll`、`!longPollUnsupported`、`ownsSync(room)`、`room.role !== "host"`。房主永远不走长轮询（否则面板 / 心跳节奏会被饿死）。
- **导航**：自动跳转（`maybeAutoOpenHostVideo` → `jumpToHostVideo(targetState)`）只在当前标签页持有同步权时触发；非 owner 仅当无 owner 记录或 owner 已失联（`looksAbandoned`）且页面可见时兜底。自动跳转走 `location.assign`，手动跳转才 `window.open` 新标签；`navigationClaim` 是共享存储的短 TTL 认领，刻意不提供释放（不能靠卸载页释放）。
- **面板渲染先比字符串再碰 DOM**：`buildRoomPanel` 必须是纯函数只返回模板字符串；`render` 比较 `lastPanelHtml` 相同就直接返回；行内 `.wp-clock` 初始为空，由 ticker 填充。不要把时间值塞回模板。
- **诊断日志**：`diagLog` 是 300 条环形缓冲，落共享 GM 存储；每次读取用「存储里的旧记录 + 本页 `pending`」合并后截断，避免多标签互相覆盖；`clear()` 直接写空数组并复位 `dirty`。设置页按钮是「导出 / 清空」（不进油猴菜单）；「导出」通过 `Blob` + 临时 `<a download>` 下载 `watch-party-diag-YYYYMMDD-HHmmss.txt`，不写剪切板。
- **模块位置**：供面板、菜单、全局事件共用的工具函数（如 `copyText`、`downloadTextFile`、`diagnosticFileName`、`followSignalState`、`playbackLabelSignal`）必须定义在模块顶层，别放进某一个闭包导致另一个闭包 `ReferenceError`；改完用真实构建 / 切片测试验证，不要只靠静态扫描。

### 文档与测试约定

- `AGENTS.md`（本文件）与 `README.md`、源码、测试、站点源文件一起随发布提交。`HANDOFF.md`、`.workbuddy/`、`site/config.json`、`worker/wrangler.toml`、`site/wrangler*.toml` 等私有文件永远不入库；真实域名 / IP / 账号 ID / 数据库 ID / SSH 私钥路径也不能出现在任何入库文件里（发布脚本自身的提示文案也一样）。
- 站点硬性约束：首页 / 教程页三个按钮文案逐字保留（`一键安装脚本` / `复制脚本代码` / `复制安装地址`）；`{{ACTIONS}}` 只能出现一次；页面零外部请求；首页样式只写在 `.home` / `.page-home` 作用域内；面板口语文案 `跟随 TA`、`不等了，继续播放` 不要"规范化"。
- `@version` 每次发布必须递增；用户可感知的变化写进 `site/src/changelog.html`；本机发布记录更新在 `HANDOFF.md`（不入库）。
- **行尾必须是 LF**：本机 Git 配置 `core.autocrlf=true`，运行时会给出 `LF will be replaced by CRLF` 警告；但源码工作区若真的被转成 CRLF，`tests/` 里按行匹配 `indent + "}"` 的 `sliceFn` 会全部失配（v2.3.13 踩过：39 个测试失败）。改完文件检查 `git diff --numstat` 确认不是整文件改写；`git apply` 补丁后的行尾也要核对。
- 改文件用编辑工具 / Node 脚本（UTF-8 LF），不要用 PowerShell `Get-Content | Set-Content`（会把中文变乱码，且可能改换行）。
- 每次改动跑 `npm test` 全量；脚本 / 流程改动补对应测试（发布流程用临时仓库模拟，不接触真实远端）。Windows 上若遇到 `spawn EPERM` 之类环境错误，先单跑一个测试文件确认是否环境问题。

### 发布操作补充

- 只跑 `npm run release`，不要绕过它单独调用 wrangler 或 ssh。流程顺序：构建 → 测试 → 版本闸门 → 本地 commit → 部署两个静态页 →（后端指纹变了才）备份数据库 / 上传 / 重启自建服务 / 校验远端指纹 → 从生产服务器逐字节核对 5 个线上地址 → 成功后 `git push origin main` 并核对远端 ref。
- 线上核对必须**从生产服务器拉取**（本机到 CDN 的链路很慢，不能用本机直拉或 CDN ETag 判断）；请求带浏览器 UA 和 `?cb=<时间戳>` 绕缓存。核对地址：首页、`/changelog/`、教程页、两处 `watch-party.user.js`。
- 部署后 CDN 可能延迟刷新导致核对失败：此时**不要重复部署**，等 20–60 秒后跑 `npm run release:verify`；全部一致后重跑 `npm run release`，版本闸门发现产物与 `.workbuddy/last-release.json` 一致会跳过构建部署，仅补做未完成的提交 / 推送。发布戳只在全部通过后写入，别手工改它。
- 只改前端脚本时后端指纹不变，不会重启自建服务器。旧的后端 Worker（只服务 1.0.x 老用户）不在脚本里，也不用随正常发版部署；确需更新才手动发 `worker/wrangler.toml`。
- 发布期间如果设置了失效的代理环境变量，先只在当前会话移除 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`，不要改系统代理。

## 文档索引

- `HANDOFF.md`（本地，不入库）：**写给下一个接手 Agent 的完整交接文档**，保留当前版本、详细发布记录、真实域名 / 主机 / 配置位置、本机环境坑与历史复盘。因为它已被 `.gitignore` 排除，**不要脱敏**，也不要把它里的私有事实搬到要入库的文件里。`AGENTS.md` 只放稳定的项目约定与不变量。
- `README.md`：面向贡献者的安装、开发与部署说明。
- `scripts/release.mjs` / `scripts/release-git.mjs`：发版与 Git 同步实现。
