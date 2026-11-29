# Atoms Demo

浏览器内的多 Agent 应用生成平台。用户先和产品 Agent 多轮构思，生成可编辑的方案卡；确认后依次经过验收标准、架构设计、多文件流式生成、浏览器内 Git 提交、Sandpack 预览和逐条自动验收，失败时最多自愈 3 轮，通过后打 tag 交付。无需注册。

## 运行与部署条件
- 浏览器：现代 Chromium 或 Firefox，需要联网（模型代理和 Sandpack 公共 bundler/CDN 都依赖网络）。
- 部署形态：静态前端加 FuncSea 后端，后端只承担模型代理。服务端环境变量：
  - `APP_AI_BASE_URL` / `APP_AI_KEY`：平台 AI 网关，由平台注入，不会下发到前端。
  - `MODEL_ALLOWLIST`：默认 `claude-opus-4.6,deepseek-v4-pro,deepseek-v4-flash,gpt-5.4`，第一个为默认模型。
  - `APP_MODEL_ALLOWLIST`：默认 `deepseek-v4-flash`，供生成应用使用。
  - `RATE_LIMIT_PER_MINUTE`（12）、`DAILY_REQUEST_QUOTA`（120）、`DAILY_TOKEN_QUOTA`（2,000,000）、`LLM_FIRST_TOKEN_TIMEOUT`（30）、`LLM_TOTAL_TIMEOUT`（180）。
- 本地开发：在 `app` 目录运行 `./start_app_v2.sh --local`；前端检查在 `app/frontend` 运行 `pnpm run lint && pnpm run build`。

## 数据说明
- 会话、方案修订、run 状态与检查点、用量、验收记录、设置（含自定义 Key）保存在 IndexedDB（`atoms-demo`）。
- 代码保存在每个项目独立的 LightningFS 仓库（IndexedDB `atoms-<projectId>`），方案、验收标准、架构和验收报告随 commit 存放在 `.atoms/` 目录。
- 服务端只记录匿名额度计数（`llm_quotas` 表，按 IP 和日期统计），不保存对话内容。

## 版本与 Git 规则
- 每次生成从 main 拉出 `candidate/vN/<runId>` 分支；验收通过后 main 快进合并并打 tag `vN`；失败时分支改名为 `failed/vN/<runId>`，main 保持不变。
- 预览历史 commit 是只读的；开分支会新建 `branch/*`；恢复会在 main 上新增一个内容相同的提交，不改写历史，也不删除 tag。
- 平台自身的发布版本为 Release V1/V2/V3，用户项目的版本用 tag v1/v2/v3 表示，两套版本互不相关。

## 评委场景复现
- S1 真实生成：在未登录、无 Key 的浏览器中打开首页 → 点示例提示词「番茄钟」→ 开始构思 → 回答问题或直接确认方案卡 → 等待交付。
  通过条件：验收记录中的必须项全部通过，Git 面板出现 tag v1，运行卡显示接口返回的 Token 用量，时间线中可以看到 request_id 和模型名。
- S2 故障与修复：首页 → 打开「待办清单（内置回放）」→ 确认 → 得到 v1 → 点「故障复现」→ 确认。
  通过条件：可以看到 3 轮修复（编译错误 → 运行时 TypeError → 断言失败），run 失败后生成 `failed/v2/...` 分支，可在 Git 面板预览；main 仍为 v1。
- S3 增量开发：在 S1 或 S2 交付的 v1 上，在对话框中描述一个新功能 → 确认方案卡 → 交付 v2。
  通过条件：在「差异」页查看 v1 → v2 的 diff，分别点「预览旧版 / 预览新版」；标为「回归」的标准全部通过。

## 自测结论（2026-11-29）
测试方法：`app/frontend/e2e/run.ts` 是无头自测台，使用真实的编排器、Git（LightningFS）、Dexie、断言 runner、postMessage bridge 和真实模型代理，只把 Sandpack 替换为「esbuild 打包 + 独立 jsdom 窗口」。结果写入 `app/frontend/e2e/results/`。
运行命令：先用 esbuild 把 `e2e/run.ts` 打包到 `e2e/.out/run.mjs`，然后执行 `node e2e/.out/run.mjs <p2|s2|s1|s13>`。

| 场景 | 结论 | 证据 |
|---|---|---|
| P2 写文件 → commit → 预览 → 注入错误 → 恢复 | 通过（无头替身） | 8/8 项通过：回读一致；运行时错误 `t.filtr is not a function` 和编译错误都被采集；失败时 main 不变；恢复提交与 v1 内容一致，预览 0 错误；过期事件被丢弃 |
| S2 故障与修复 | 通过（无头替身） | v1 的 AC-1..3 经 postMessage 回传通过；v2 修复链：BUILD → RUNTIME（todos.filtr）→ AC-5（数量 1）→ AC-5（数量 3），fixRound=3，状态 failed；`failed/v2/*` 分支与 main=v1 都能分别预览 |
| DSL 回归（不调用模型） | 通过（无头替身） | 受控输入 + 模块级 sending 状态 + 挂起请求：T-1 发送、T-2 上条请求挂起后的新测试、T-3 刷新后保留并可继续发送全部通过；import 了 uuid 但 package.json 未声明，在提交前被拦截 |
| S1 复测（第二轮修复后） | 阻塞：AI 余额不足 | 根因已查明：用后端同一份 AI Key 直接请求上游（openai SDK 和 curl 各 1 次最小请求），都返回 HTTP 403 `{"code":"insufficient_ai_balance","message":"AI balance is insufficient to finish the operation. Please go to the settings to top up."}`。凭证本身有效（FuncSea 状态 READY），只是余额用完；第一轮 S1 的 5 次调用成功，说明是中途耗尽。原先把 403 一律归为「凭证无效」，现已改为识别余额错误：返回 `code=quota` 并提示充值，也不再做无意义的鉴权重试。S1/S3 需要充值后重跑 |
| S1 真实生成 | 部分通过 / 未完成 | 真实调用 claude-opus-4.6 共 5 次，usage 来自接口，合计 48,349 tokens，每次都有 request_id；第 0 轮缺少 `uuid` 依赖导致构建失败 → 第 1 轮修复后构建和运行通过，AC-1、AC-2 通过，AC-3/4/5 失败（发送按钮处于禁用状态）；第 2 轮修复时，平台 AI 网关对所有模型持续返回凭证错误，run 被中断（interrupted），未打 tag |
| S1 生成应用调用 /app-chat | 未验证 | S1 没有交付，因此无法检查页面上的 request_id；服务端此前已用 curl 验证 /app-chat 流式返回正常 |
| S3 增量开发 | 未验证 | 依赖 S1 交付，网关故障期间无法运行；v1→v2 diff 和新旧版本分别预览的代码路径，只在 S2 的 failed 分支预览中覆盖到 |
| 真实 Sandpack 跨域 iframe | 待浏览器验证 | 沙箱中 codesandbox 依赖 CDN 返回 403，只能在用户浏览器里验证 |
| P1 公开地址匿名调用 | 待用户发布后验证 | 需要用户点击 Publish；服务端无鉴权流式调用已经验证 |

模型名说明：请求的是 `claude-opus-4.6`，上游实际返回 `claude-opus-5-5`（`deepseek-v4-flash` 实际返回 qwen 系列）。原因是平台 AI 网关会对模型别名做路由。运行卡「模型」行、时间线「调用完成」事件和交付总结都会同时显示请求模型和上游返回的模型名。

## 已知限制
- 内置模型可能限流，或当日额度用完；此时界面会提示等待时间，也可以在「模型设置」中改用自定义接口（需要支持 CORS）。
- 验收 runner 在每条测试开始前、以及 reload 步骤中，会中止生成应用进行中的 fetch 请求；click 步骤最多等待 3 秒让按钮变为可用。依赖真实模型回复的标准默认标为人工项。
- 平台网关凭证错误以 `auth` 类型返回，AI 余额不足（`insufficient_ai_balance`）以 `quota` 类型返回；两种情况下 run 都会被标为 interrupted，不计入修复轮次，界面会分别提示「检查凭证」或「充值后点继续，或改用自定义接口」。
- 平台 AI 网关偶发鉴权错误时，服务端会在打开流之前退避重试 2 次；如果仍然失败，run 会标记为 interrupted，可从检查点继续。
- Sandpack 公共 bundler 首次解析依赖较慢，预览超时会自动重试 2 次，不消耗修复预算。
- DSL 中的 reload 并非真实页面重载：它通过卸载并重新挂载 App 来模拟，localStorage 会保留，但模块级变量不会重置。含 reload 步骤的验收记录会自动附上这条限制说明。
- 生成应用不支持独立后端、数据库、真实登录、跨设备同步和支付。
- 成本未内置可确认的费率，因此显示为「未知」。
- V1 只提供只读代码查看；在线编辑、导出 ZIP（V2），圈选修改、GitHub 推送、云端分享（V3）尚未实现。

## GitHub 仓库与版本迭代
- 目标仓库：https://github.com/mhn0207/atmos-agent （已由用户创建，脚本不会新建仓库）。状态：2026-11-29 已推送 main，远端 sha 为 `c7f6217246e2c46ee64f5b64e3de7b276f5ea71d`，未推送任何 tag，保留了远端 LICENSE 初始提交。之后迭代时重复执行发布命令即可。
- 配置 Token：在 Atoms Cloud > Keys 中添加 `GITHUB_TOKEN`（fine-grained token，需要该仓库的 Contents: Read and write 权限）。不要把 Token 写进代码、`.env` 或提交记录。
- 发布：在仓库根目录执行 `python app/backend/scripts/github_publish.py --include-worktree`。
  - 脚本先把本地仓库克隆到可写的临时目录。
  - `--include-worktree` 会把工作区中尚未提交、且未被 `.gitignore` 排除的改动同步为一个新提交。
  - 远端已有本地没有的提交（例如 GitHub 上带 LICENSE 的 Initial commit）时，会合并并保留远端文件；有冲突就中止，不会强推。
  - 只推送 `main` 分支，不推送任何 tag。
- 常用参数：
  - `--repo-url <HTTPS 地址>` 或 `--owner <所有者> --name <仓库名>`：指定其他已有仓库。
  - `--branch`：要推送的分支，默认 `main`。
  - `--dry-run`：完成克隆、同步和合并后只打印待推送的提交，不推送，也不需要 Token。
  - `--with-tags`：额外推送 `release-*` tag。
- 凭证处理：Token 只通过临时 `GIT_ASKPASS` 在推送时使用，不写入 remote 配置或 URL，脚本输出会脱敏。脚本可以重复执行。
- 提交规范：使用 conventional commits 格式（`feat:` / `fix:` / `docs:` / `chore:`），说明可以用中文。
- Tag 规则：
  - 本仓库只用 `release-v1`、`release-v2`、`release-v3` 标记平台自身的 Release V1/V2/V3，且只在对应验收清单全部通过后才打 tag。目前 V1 验收还没通过，所以还没有打任何 `release-*` tag。
  - 用户生成项目的 `v1`、`v2`… tag 只存在于浏览器内的 LightningFS 仓库，不会推送到本仓库，两套版本号互不相关。
  - 本地 Git 里由平台版本服务自动生成的 `v1`、`v2` tag 与 Release V1/V2 无关，永远不推送。
- 当前限制：Atoms 工作区的 Git 目录由平台以只读方式挂载，提交由平台自动生成，因此不能在工作区直接 commit。发布脚本会在可写的临时克隆中生成提交和合并提交，再推送，LFS 对象也会一并复制。

## 未决事项
| 事项 | 当前假设 | 验证方法 | 不成立时的备选 |
|---|---|---|---|
| 匿名调用平台 AI | 同源代理可以匿名流式调用 | 已在服务端用无鉴权请求验证流式 delta 和 usage；公开地址待在 Preview/发布后复测 | 自建 Serverless 代理，或用户自填 Key 加录制回放 |
| Sandpack 公共 bundler | 可用 | S2 回放实测 | 自建 bundler 或 esbuild-wasm |
| 跨域 iframe 断言 | 注入 runner 并通过 postMessage 回传 | S2 中 AC-5 失败可以被检出 | 只做构建和运行时检查，其余人工确认 |
| 生成应用调用模型 | /app-chat 受限路由可用 | 已用 curl 验证流式返回 | 改为模拟回复，或由用户自填 Key |
| LightningFS 配额与隐私模式 | 正常可用 | 手动测试 | 内存模式运行并提示导出 |
