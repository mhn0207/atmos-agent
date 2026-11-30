# Atoms Demo

浏览器内的多 Agent 应用生成平台。用户先和产品 Agent 多轮构思，生成可编辑的方案卡；确认后依次经过验收标准、架构设计、多文件流式生成、浏览器内 Git 提交、Sandpack 预览和逐条自动验收，失败时最多自愈 3 轮，通过后打 tag 交付。无需注册。

本次变更、验收结果和下一阶段优先级见 [本次交付说明](docs/delivery-notes.md)。

## 本地启动与评委体验

内置待办示例无需账号、模型 Key 或后端。请使用 Chromium 并保持联网，预览通过 Sandpack 加载。启动命令在 Windows PowerShell 和其他常用终端均可运行。验证环境为 Node.js 24.22.3 和 pnpm 11。

```sh
cd app/frontend
pnpm install --frozen-lockfile
pnpm run dev --host 127.0.0.1 --port 4179 --strictPort
```

1. 打开 `http://127.0.0.1:4179/`，点「体验途中补充」，确认方案卡。等 `v1` 交付后，在预览里添加两条待办并完成其中一条。
2. 点「继续演示」并确认筛选方案。代码生成步骤会等待。点「填入『默认显示未完成』」，再点「补充到本次」。看到「已收到」后，可以任选一条路径。
   - **继续回放**。等 `v2` 交付，从原消息点「查看对应验收」和「打开 v2」。首屏只显示未完成项，点「全部」能看到之前完成的那一条。
   - **取消本次回放**。仍可使用 `v1`。刷新页面，确认待办仍在，补充回到草稿，任务保持取消。

两条路径可分别从首页创建新演示项目。首页的「待办清单（内置回放）」也可单独体验「故障复现」。三轮修复失败后可以从 Git 面板查看失败分支。成功交付后可在「差异」面板比较版本，或从「代码」导出 ZIP。

内置示例的方案与代码采用固定回放。构建、DOM 验收、Git 分支、版本交付和 ZIP 导出在浏览器中真实执行。手动代码编辑也无需 Key。提交圈选修改或自由描述新应用需要可用的模型连接。

### 执行中补充与取消

普通生成和增量运行支持途中补充。补充可以更新本次尚未交付的验收规则，改变已交付行为需要确认。手动改代码、圈选修改和交付期间可以保存聊天草稿。刷新后，中断的任务需要用户点击「从检查点继续」。已开始的交付会对账补齐 Git 引用和运行状态。项目草稿需要用户主动发送。

补充可在排队时撤回，随后依次显示「正在应用」和「已应用」。引导演示在代码生成步骤等待「继续回放」。普通生成和普通回放会在当前步骤结束后自动处理。

在补充消息下打开「查看对应验收」，可以看到这条补充新增或修改的验收项、结果和实际观察。交付完成后点「打开 v2」查看该版本。验收失败时可以从同一条消息查看原因和当前可用版本。取消时退回草稿的补充也会显示当前可用版本。历史补充如果没有保存验收关联，会在展开后标明。

## 运行与部署条件
- 浏览器：现代 Chromium 或 Firefox，需要联网（模型代理和 Sandpack 公共 bundler/CDN 都依赖网络）。
- 部署形态：静态前端加 FuncSea 后端，后端只承担模型代理。服务端环境变量：
  - `APP_AI_BASE_URL` / `APP_AI_KEY`：平台 AI 网关，由平台注入，不会下发到前端。
  - `MODEL_ALLOWLIST`：默认 `claude-opus-4.6,deepseek-v4-pro,deepseek-v4-flash,gpt-5.4`，第一个为默认模型。
  - `APP_MODEL_ALLOWLIST`：默认 `deepseek-v4-flash`，供生成应用使用。
  - `RATE_LIMIT_PER_MINUTE`（12）、`DAILY_REQUEST_QUOTA`（120）、`DAILY_TOKEN_QUOTA`（2,000,000）、`LLM_FIRST_TOKEN_TIMEOUT`（30）、`LLM_TOTAL_TIMEOUT`（180）。
- 本地开发：在 `app` 目录运行 `./start_app_v2.sh --local`；前端检查在 `app/frontend` 运行 `pnpm run lint && pnpm run build`。

## 数据说明
- 会话、方案修订、运行状态与检查点、项目聊天草稿、补充处理状态、用量、验收记录、设置（含自定义 Key）保存在 IndexedDB（`atoms-demo`）。
- 代码保存在每个项目独立的 LightningFS 仓库（IndexedDB `atoms-<projectId>`），方案、验收标准、架构和验收报告随 commit 存放在 `.atoms/` 目录。
- 新项目的应用预览数据按项目隔离，并随当前已交付版本延续。候选验收、历史版本和失败分支使用临时存储。已有项目的当前预览仍读取原有的数据位置。
- 服务端只记录匿名额度计数（`llm_quotas` 表，按 IP 和日期统计），不保存对话内容。
- Demo 无需登录，模型调用走带限额的 `/api/v1/llm` 接口。额度只由服务端更新。

## 版本与 Git 规则
- 每次生成从 main 拉出 `candidate/vN/<runId>` 分支；验收通过后 main 快进合并并打 tag `vN`；失败时分支改名为 `failed/vN/<runId>`，main 保持不变。
- 预览历史 commit 是只读的；开分支会新建 `branch/*`；恢复会在 main 上新增一个内容相同的提交，不改写历史，也不删除 tag。
- 平台自身的发布版本为 Release V1/V2/V3，用户项目的版本用 tag v1/v2/v3 表示，两套版本互不相关。

## 评委场景复现

建议先跑一次从需求到可用预览的主流程，再演示途中补充和取消。主流程展示产品方案、代码生成、浏览器验收和 Git 版本交付。途中补充展示用户如何在 Agent 工作时调整需求，以及旧版如何在取消后继续可用。

- **自由生成**。配置可用的模型连接后，从首页输入一个任务，例如「做一个简洁的中文待办清单，支持添加、勾选完成和刷新后保留」。确认方案卡，等待交付 `v1`，在右侧预览实际添加并完成一条待办。
- **途中补充**。在 `v1` 上生成筛选功能。生成过程中提交「默认显示未完成」。观察补充状态，交付后验证已完成项首屏隐藏，点击「全部」仍能看到它。若模型提出修改已交付的验收规则，页面会列出受影响规则和具体行为，确认后继续同一次运行。
- **取消**。用内置待办重跑增量，在补充排队时取消。在旧版预览检查待办，再刷新确认补充留在草稿中。内置回放可重复验证这一交互，启动步骤见上文。

本地 Chrome 已跑通真实模型待办 `v1 → v2`。`v1` 的必需验收为 7/7，`v2` 为 12/12。运行中补充修改了默认筛选，用户确认两条旧规则的调整后，原 `v2` 任务继续交付。真实刷新后，未完成待办仍在首屏，切到「全部」可看到保留完成状态的旧待办。

- S1 真实生成：在未登录、无 Key 的浏览器中打开首页 → 点示例提示词「番茄钟」→ 开始构思 → 回答问题或直接确认方案卡 → 等待交付。
  通过条件：验收记录中的必须项全部通过，Git 面板出现 tag v1，运行卡显示接口返回的 Token 用量，时间线中可以看到 request_id 和模型名。
- S2 故障与修复：首页 → 打开「待办清单（内置回放）」→ 确认 → 得到 v1 → 点「故障复现」→ 确认。
  通过条件：可以看到 3 轮修复（编译错误 → 运行时 TypeError → 断言失败），run 失败后生成 `failed/v2/...` 分支，可在 Git 面板预览；main 仍为 v1。
- S3 增量开发：在 S1 或 S2 交付的 v1 上，在对话框中描述一个新功能 → 确认方案卡 → 交付 v2。
  通过条件：在「差异」页查看 v1 → v2 的 diff，分别点「预览旧版 / 预览新版」；标为「回归」的标准全部通过。

## 在线编辑与 ZIP 导出

- 在已交付项目打开「代码」，选中 `src/App.tsx` 或应用组件、样式等现有源码，然后点「编辑代码」。可以在文件树中切换文件并累计改动，草稿保留在当前打开的项目中，直到切换项目或刷新页面。入口、依赖清单、平台 AI 客户端和历史快照为只读。
- 「提交验收」将手动改动保存到候选分支，并运行构建、运行时检查和上一版回归项。通过后自动交付新版本。失败则保留失败分支，可回到当前版本继续编辑草稿。
- 「导出 ZIP」下载当前查看的 Git 快照，历史快照也可导出。压缩包包含应用源码和本地 Vite 启动配置。解压后运行 `npm install`、`npm run dev`，生产构建使用 `npm run build`。使用平台 AI 的应用需要另外配置模型代理。

## 预览圈选修改（V3）

1. 在可写标签页打开项目当前已交付版本，切到「预览」，等右上角的「圈选修改」可用。
2. 点「圈选修改」，把鼠标移到想改的元素上，再点击蓝框。表单会显示 JSX 文件、行列和标签。填入改动要求后点「提交修改」。
3. 候选会在预览中加载，并执行构建、运行时检查与上一版回归。验收通过后交付新版本。若候选未通过，预览会回到当前已交付版本，可从 Git 面板打开失败分支。

提交时，平台把修改要求、选中元素所在文件、关联样式和回归规则发给当前配置的模型。圈选支持能定位到模板源码的 JSX DOM 元素。列表中的重复元素可能来自同一段 JSX，生成的修改可能影响同模板的多项。第三方组件内部没有项目源码位置，圈选可落到外层有源码的元素。可更新的文件限于目标 TSX、全局样式和目标文件直接导入的现有样式。自动检查覆盖旧版行为，视觉效果需要在预览中查看。

### V3 独立验收增量

| 增量 | 授权、数据和部署依赖 | 通过条件 |
|---|---|---|
| 圈选修改 | 可写标签页内操作，沿用现有模型配置和 Sandpack。位置绑定当前 Git 提交和预览会话。 | 点选能定位 JSX。成功候选可预览，通过旧版回归后交付。失败候选仍可打开，当前版本继续可用。 |
| 生成应用推送到 GitHub（待开发） | 先选用户有权写入的现有仓库和目标分支，确认要发送的快照、文件范围和仓库可见性。建议使用用户授权的 GitHub App，仅为选中的仓库申请 Contents 写权限。需要服务端处理授权回调和凭证。首个增量只发送应用导出所需文件，按目标仓库分支历史追加，浏览器内部标签和历史留在本地。 | GitHub API 替身覆盖用户取消、权限不足、分支冲突、成功响应和重试。获得真实操作授权后，用指定测试仓库核对提交内容，分支出现并发更新时保留对方的提交。[用户授权](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) · [分支引用 API](https://docs.github.com/en/rest/git/refs#update-a-reference) |
| 生成云端分享链接（待开发） | 由用户选择一个已交付快照，确认访问范围并授权上传。需要服务端发布身份、快照存储、权限和撤销记录，以及独立域名上的隔离预览。链接固定到发布时的提交。首个增量只发布应用文件，平台模型配置、对话、验收和工作分支留在本地。使用模型的应用依赖接收端可访问且受限的模型代理。 | 替身覆盖发布、跨浏览器打开、更新本地 main 后旧链接仍指向同一提交、撤销后失效。上线验收覆盖真实存储权限、隔离域名及模型代理。 |

## 自测结论（2026-11-29）
测试方法：`app/frontend/e2e/run.ts` 是无头自测台，运行实际编排器、LightningFS、Dexie、断言 runner 和 postMessage bridge。预览由 esbuild 与 jsdom 替代，`s1` 和 `s13` 需连接真实模型代理，`v3` 使用流式模型替身。结果写入 `app/frontend/e2e/results/`。
在 `app/frontend` 下运行：

```sh
pnpm exec esbuild e2e/run.ts --bundle --platform=node --format=esm --packages=external --outfile=e2e/.out/run.mjs
node --import fake-indexeddb/auto e2e/.out/run.mjs v2
```

其他场景可将 `v2` 替换为 `v3`、`p2`、`s2`、`dsl`、`steering`、`verify-timeout`、`s1` 或 `s13`。可设置 `E2E_RESULTS_DIR` 将结果写到自选目录。运行 `steering` 可复测途中补充、旧规则继承、方案确认和交付中断对账。运行 `verify-timeout` 可复测验收超时重试和失败分支保留。这两组检查均无需模型 Key。

用 Chrome 和实际 Sandpack 预览验证聊天操作、刷新和版本数据时，在 `app/frontend` 启动 `pnpm exec vite --host 127.0.0.1 --port 4173 --strictPort`，再运行 `node e2e/steering-browser.mjs`。测试会拦截模型网络请求，并在取消场景使用可控的迟到响应。

同一服务上运行 `node e2e/guided-replay-browser.mjs`，会从两个干净的 Chrome 会话分别走首页入口的继续交付和刷新、继续、取消路径，并输出各自耗时和实际模型网络请求数。可用 `E2E_ORIGIN` 设置服务地址。

2026-11-30 本机用 Chrome 158.0.8127.37 实测。首页到 `v2` 预览约 50 秒。刷新、显式继续、取消再刷新并确认草稿和 `v1` 约 33 秒。两条路径均为 0 次模型网络请求。

| 场景 | 结论 | 证据 |
|---|---|---|
| P2 写文件 → commit → 预览 → 注入错误 → 恢复 | 通过（无头替身） | 8/8 项通过：回读一致；运行时错误 `t.filtr is not a function` 和编译错误都被采集；失败时 main 不变；恢复提交与 v1 内容一致，预览 0 错误；过期事件被丢弃 |
| S2 故障与修复 | 通过（无头替身） | v1 的 AC-1..3 经 postMessage 回传通过；v2 修复链：BUILD → RUNTIME（todos.filtr）→ AC-5（数量 1）→ AC-5（数量 3），fixRound=3，状态 failed；`failed/v2/*` 分支与 main=v1 都能分别预览 |
| DSL 回归（不调用模型） | 通过（无头替身） | 受控输入 + 模块级 sending 状态 + 挂起请求：T-1 发送、T-2 上条请求挂起后的新测试、T-3 刷新后保留并可继续发送全部通过；import 了 uuid 但 package.json 未声明，在提交前被拦截 |
| S1 复测（第二轮修复后） | 阻塞：AI 余额不足 | 根因已查明：用后端同一份 AI Key 直接请求上游（openai SDK 和 curl 各 1 次最小请求），都返回 HTTP 403 `{"code":"insufficient_ai_balance","message":"AI balance is insufficient to finish the operation. Please go to the settings to top up."}`。凭证本身有效（FuncSea 状态 READY），只是余额用完；第一轮 S1 的 5 次调用成功，说明是中途耗尽。原先把 403 一律归为「凭证无效」，现已改为识别余额错误：返回 `code=quota` 并提示充值，也不再做无意义的鉴权重试。S1/S3 需要充值后重跑 |
| S1 真实生成 | 部分通过 / 未完成 | 真实调用 claude-opus-4.6 共 5 次，usage 来自接口，合计 48,349 tokens，每次都有 request_id；第 0 轮缺少 `uuid` 依赖导致构建失败 → 第 1 轮修复后构建和运行通过，AC-1、AC-2 通过，AC-3/4/5 失败（发送按钮处于禁用状态）；第 2 轮修复时，平台 AI 余额用完（上游 403 `insufficient_ai_balance`；当时被误报为「凭证错误」，现已更正），run 被中断（interrupted），未打 tag |
| S1 生成应用调用 /app-chat | 未验证 | S1 没有交付，因此无法检查页面上的 request_id；服务端此前已用 curl 验证 /app-chat 流式返回正常 |
| S3 增量开发 | 未验证 | 依赖 S1 交付，网关故障期间无法运行；v1→v2 diff 和新旧版本分别预览的代码路径，只在 S2 的 failed 分支预览中覆盖到 |
| 真实 Sandpack 跨域 iframe | 待浏览器验证 | 沙箱中 codesandbox 依赖 CDN 返回 403，只能在用户浏览器里验证 |
| P1 公开地址匿名调用 | 待用户发布后验证 | 需要用户点击 Publish；服务端无鉴权流式调用已经验证 |

模型名说明：请求的是 `claude-opus-4.6`，上游实际返回 `claude-opus-5-5`（`deepseek-v4-flash` 实际返回 qwen 系列）。原因是平台 AI 网关会对模型别名做路由。运行卡「模型」行、时间线「调用完成」事件和交付总结都会同时显示请求模型和上游返回的模型名。

## 模型提供方：中转站（用户自有，默认 OpenAI 协议）+ 平台内置 AI
- 环境变量 `LLM_PROVIDER=auto|relay|platform`，默认 `auto`。
  - `auto`：三项 RELAY_* 都已配置时，先用中转站，再用平台网关；中转站在首 token 之前返回鉴权、限流或额度错误时，自动切换到平台网关。没配置中转站时只用平台网关。
  - `relay`、`platform`：只用指定的那一个提供方。

### 中转站配置（服务端代理）
- 在 Atoms Cloud > Keys 中配置以下几项。它们只存在于服务端环境变量里，不会写进代码，也不会发给前端或打进日志：
  - `RELAY_API_KEY`：中转站的密钥。
  - `RELAY_BASE_URL`：中转站地址，例如 `https://你的中转站域名/v1`。
  - `RELAY_MODEL`：中转站上的模型名，没有默认值，例如 `cn-flash`。走中转站时，/chat 和 /app-chat 都会使用这个模型。
  - `RELAY_PROTOCOL`：可选，`openai`（默认）或 `anthropic`。
- `RELAY_PROTOCOL=openai`（OpenAI Chat Completions）：请求 `POST {BASE_URL}/chat/completions`，带 `stream=true` 和 `stream_options.include_usage`，用 `Authorization: Bearer` 鉴权；HTTP 错误码的分类规则与下面的 anthropic 模式相同。
- `RELAY_PROTOCOL=anthropic`（Anthropic Messages）：请求 `{BASE_URL}/v1/messages`（地址本身以 `/v1` 结尾时不会重复拼接），同时带 `x-api-key` 和 `Authorization: Bearer` 两个请求头。
- 注意：服务端代理运行在云端，访问不到你电脑上的 `127.0.0.1` 等本机地址。本机中转站请改用下面的「浏览器直连」。
- anthropic 模式的请求固定带 `anthropic-version: 2023-06-01`、`stream=true` 和 `max_tokens`。OpenAI 格式里的 system 消息会合并成顶层的 `system` 字段，连续的同角色消息会合并成一条。
- 流式事件的转换：
  - `message_start` 提供实际模型名和 input_tokens。
  - `text_delta` 转成正文，`thinking_delta` 转成推理摘要。
  - `message_delta` 提供 output_tokens 和结束原因。
  - `error` 事件会先归类，再返回给前端。
- 错误分类：
  - 401/403 → `auth`
  - 429 → `rate_limit`
  - 402，或错误信息里提到余额、额度 → `quota`
  - 5xx 或 overloaded → `server`
- 配置好以后，需要重启后端进程才会生效，生效后可以在 `/status` 里看到，`relay_protocol` 字段显示当前使用的协议。

### 浏览器直连 DeepSeek（推荐，只需自己的 API Key）
- 打开右上角「模型设置」，点顶部预设「DeepSeek 官方接口」。Base URL 自动填入 `https://api.deepseek.com`，模型可选 `deepseek-chat`（默认，速度快、适合编排）或 `deepseek-reasoner`（带推理链，更慢更贵）。
- 在「API Key」里填入在 [platform.deepseek.com](https://platform.deepseek.com/api_keys) 创建的 Key，点「保存」。Key 只保存在当前浏览器的 IndexedDB，请求由浏览器直接发往 DeepSeek 官方接口（`POST https://api.deepseek.com/chat/completions`，Bearer 鉴权，流式 SSE），不经过平台服务器，也不需要平台 AI 余额。
- 保存后所有 Agent（构思、验收标准、架构、工程师、修复、圈选修改）都改用 DeepSeek，顶栏显示「DeepSeek · deepseek-chat」；运行卡、时间线和交付总结里的模型名、usage、request_id 照常记录。点「测试连接」会依次检查 Base URL、Key 是否填写、网络/CORS、鉴权（401/403 会直接提示 Key 无效）、模型是否存在和流式输出。
- DeepSeek 官方接口允许浏览器跨域调用（`Access-Control-Allow-Origin` 回显当前页面域名），本地开发和生产域名都能直接用，不需要额外配置 CORS 代理。
- 注意：生成应用内部的 AI 回复类功能仍然走云端 `/api/v1/llm/app-chat`，受平台额度和余额限制，不会使用你浏览器里的 DeepSeek Key；涉及这类功能时，方案卡默认选择「模拟回复」档。如果想让生成应用也用 DeepSeek，目前需要配置服务端中转站（见上文 `RELAY_*`，`RELAY_BASE_URL=https://api.deepseek.com`、`RELAY_MODEL=deepseek-chat`）。
- 换设备、清空浏览器数据或换浏览器后需要重新填写 Key；请勿在公共设备上保存 Key。

### 浏览器直连本机中转站（自定义模型接口）
- 打开右上角「模型设置」，选择「自定义 OpenAI 兼容接口」，然后填写：
  - Base URL：例如 `http://127.0.0.1:3065/v1`
  - 模型名：例如 `cn-flash`
  - API Key：只保存在当前浏览器的 IndexedDB 里，请求直接从浏览器发往中转站，不经过平台服务器。
- 已知限制（「测试连接」会给出对应的诊断提示）：
  1. 只有运行中转站的那台电脑上的浏览器能用。换设备、分享给别人，或者让云端后端去连，都访问不到。
  2. 混合内容：从 https 页面请求 http 地址时，Chrome、Edge、Firefox 把 `127.0.0.1` 和 `localhost` 当作可信来源，一般会放行；Safari 可能会拦截。
  3. 本地网络访问：Chrome 会弹出「允许访问本地网络设备」的权限提示（Local Network Access），需要点允许。旧版的 Private Network Access 机制还要求中转站在 OPTIONS 预检响应里返回 `Access-Control-Allow-Private-Network: true`。
  4. CORS：中转站需要返回 `Access-Control-Allow-Origin`（当前页面的域名或 `*`），并允许 `Authorization` 和 `Content-Type` 请求头，以及 `GET`、`POST`、`OPTIONS` 方法。
- 预设「本机中转站（OpenAI 协议）」：在「模型设置」顶部点击该预设，会自动填入 Base URL `http://127.0.0.1:3065/v1` 和模型 `cn-flash`，API Key 留空由你自己填写（只存本地 IndexedDB）。保存后所有 Agent 都改用它，顶栏显示「本机中转站 · cn-flash」。
  - 「测试连接」失败时，会直接列出中转站需要返回的 CORS 响应头（Allow-Origin 为当前页面域名，Allow-Methods、Allow-Headers，以及 Access-Control-Allow-Private-Network: true）。
  - 生成应用的真实模型调用走云端 /app-chat，访问不到本机中转站。所以在这个模式下，方案卡里 AI 回复类功能默认选「模拟回复」档，界面会附一句提示。
- 平台没有实际连过用户本机的中转站，上面这些限制只是按浏览器规则推断出来的，需要用户在自己的浏览器里点「测试连接」确认。

### 状态与展示
- `/api/v1/llm/status` 的 `provider` 字段会显示当前生效的提供方、回退顺序、中转站协议，以及中转站三项配置是否已配置（只显示是/否）。
- 运行卡「模型」行、时间线「调用完成」事件和交付总结，会显示「提供方：请求模型 → 实际模型」；接口没有返回 usage 时显示「未知」。生成应用的 `atomsAi.chat()` 返回的结果里也包含实际的 `provider` 和 `model`。

## 线上匿名验收（2026-11-30，无登录 Chrome）

线上地址 <https://mmmagent.pub.atoms.world/>，用无登录浏览器实测。**注意：线上构建对应 `a793d27`，不是 `main` 的 `3789d51`**——首页没有「体验途中补充」入口，线上验收按该版本实际能力执行。

| 场景 | 结论 | 证据 |
|---|---|---|
| 首页与内置回放 | 通过 | 首页渲染正常；打开「待办清单（内置回放）」→ 确认并生成 → 18s 交付 v1，验收 5/6（AC-4 为可选人工项），修复 0 轮 |
| 预览交互 | 通过 | 预览 iframe 里添加两条待办、勾选一条，统计从「共 1 项 · 已完成 0」变为「共 3 项 · 已完成 1」 |
| 刷新持久化 | 通过 | 刷新页面后项目自动重开，预览恢复为含 3 条待办、1 条完成的 v1 |
| 故障复现 | 通过 | 38s 走完编译错误 → 运行时异常 → 断言失败 3 轮修复，生成 `failed/v2` 分支，main 保持 v1，失败分支可预览 |
| 自由生成（真实模型） | 部分通过 | 真实模型经中转站返回（9 次 `/chat` 调用全部 200），多轮澄清 2 轮后给出方案卡；倒计时器生成 v1 后 3 轮修复用尽仍未通过 AC-5「结束时显示完成文案」，转入 `failed/v1` 分支，main 保持空。修复链完整可追溯，UI 显示「提供方：claude-opus-4.6 → deepseek-flash」，Token 48,804，耗时 200s |
| 后端模型代理 | 通过 | `/api/v1/llm/status` 返回 `provider.effective=relay`，relay 三项已配置；`/chat` 与 `/app-chat` 均返回 200，SSE 事件含 usage 与 request_id |

自由生成失败的根因是验收标准要求 `completion-message` 元素在计时结束后可见，而工程师 3 轮修复都没让该元素稳定出现。这正是「验收合同」按设计工作：不达标就不交付，失败产物留在 `failed/v1` 分支可查。要提升通过率，需要在验收标准生成阶段约束「元素必须常驻渲染、只切换可见性」这类可稳定断言的写法。

## 已知限制
- 平台 AI 免费额度（$1）已用完。推荐在「模型设置」中点「DeepSeek 官方接口」预设并填入自己的 DeepSeek API Key（浏览器直连，见上文）；也可以配置服务端中转站（RELAY_*），或给 Cloud & AI Wallet 充值。中转站目前还没有经过真实请求验证。
- 内置模型可能限流，或当日额度用完；此时界面会提示等待时间，也可以在「模型设置」中改用自定义接口（需要支持 CORS）。
- 验收 runner 在每条测试开始前、以及 reload 步骤中，会中止生成应用进行中的 fetch 请求；click 步骤最多等待 3 秒让按钮变为可用。依赖真实模型回复的标准默认标为人工项。
- 平台网关凭证错误以 `auth` 类型返回，AI 余额不足（`insufficient_ai_balance`）以 `quota` 类型返回；两种情况下 run 都会被标为 interrupted，不计入修复轮次，界面会分别提示「检查凭证」或「充值后点继续，或改用自定义接口」。
- 平台 AI 网关偶发鉴权错误时，服务端会在打开流之前退避重试 2 次；如果仍然失败，run 会标记为 interrupted，可从检查点继续。
- Sandpack 公共 bundler 首次解析依赖较慢，预览超时会自动重试 2 次，不消耗修复预算。
- DSL 中的 reload 并非真实页面重载：它通过卸载并重新挂载 App 来模拟，localStorage 会保留，但模块级变量不会重置。含 reload 步骤的验收记录会自动附上这条限制说明。
- 生成应用不支持独立后端、数据库、真实登录、跨设备同步和支付。
- 成本未内置可确认的费率，因此显示为「未知」。
- 当前已接入在线编辑、ZIP 导出和圈选修改。生成应用推送到 GitHub、云端分享属于 V3 后续增量。

## GitHub 仓库与版本迭代
- 目标仓库为 [mhn0207/atmos-agent](https://github.com/mhn0207/atmos-agent)。2026-11-30 核对远端 `main` 为 `3c6f66e`。V2 提交 `609f58b` 和本次 V3 圈选修改在本地分支中。以下是发布平台源码的历史脚本，使用前需取得本次远端写入授权。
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
