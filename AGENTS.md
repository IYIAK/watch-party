# 项目约定（一起看 · 视频同步）

## 发布 = 部署 + GitHub 同步

- **“发布 / 上线 / 改完直接上线”包含 git commit 和 git push，不需要再次询问用户。**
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

## 文档索引

- `HANDOFF.md`（本地）：当前版本、线上发布记录、本机环境坑、私有配置位置。
- `README.md`：面向贡献者的安装、开发与部署说明。
- `scripts/release.mjs` / `scripts/release-git.mjs`：发版与 Git 同步实现。
