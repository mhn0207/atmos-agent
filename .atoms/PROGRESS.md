---
last_updated: 2026-11-29T12:58:34Z
---

# Requirements & Progress

## Requirements Overview

- 交付修订后的产品方案、技术选型表、端到端执行流程、V1 验收清单、任务依赖、README 和未决事项。
- 技术选型表覆盖平台 8 个模块（项目界面、模型接入层、编排器、元数据、文件与 Git、预览运行时、验收执行、部署），每项写明运行位置、依赖、输入、输出、失败处理、理由、限制和验证方法。
- 写明生成应用 V1 模板：文件结构、依赖白名单、数据存储、外部服务规则，以及不支持能力的降级选项。
- 给出完整调用链：用户输入 → 编排器 → LLM 客户端 → 代理或自定义端点 → 结构化输出 → Git commit → Sandpack → 带 runId+sha 的事件 → 验收记录 → 修复或交付 → tag 与 current 指针 → UI 刷新。
- 定义 capabilities.json 的结构及产品 Agent 五步工作方式；方案卡包含产品目标、用户流程、首版范围、技术方案摘要、关键依赖、待验证项、路线图和验收方式，并支持修订号。
- AI 聊天应用三档（模拟 / 真实模型 / 跨设备同步）分别写明技术方案、依赖和验收标准；真实模型档的验收要包含网络请求记录（请求 id、model、usage），并证明回复不是模拟。
- 模型接入：/api/llm 的模型白名单、速率限制、匿名额度和超时规则；自定义模型的“测试连接”诊断，分别检查 DNS/网络、CORS 预检、401、模型不存在、不支持流式。
- 编排流程：每个阶段写明输入、zod schema、进入下一阶段的条件和失败处理（PlanSpec、AcceptanceSpec[]、ArchSpec、ChangeSet），并覆盖刷新恢复、快速模式和增量版本（回归标准与新标准一起跑）。
- 验收记录字段：criterionId、标准、验证方式（auto_dom / build / runtime / manual）、动作、观察结果、结论（pass / fail / unverified）、runId、commitSha、时间；给出通过与失败各一个示例。
- 阻止交付的条件：构建失败、页面无法运行、任一自动项失败、任一必须人工项未确认；可选人工项未验证时允许交付，但在交付报告中列出。
- Git 交付机制：存储划分、提交时机、命名规则、候选与失败流程、按 commitSha 回查验收结果、三种历史操作、两个恢复场景（commit 与 run 对账、多标签页锁），以及打开项目时的一致性检查（不一致的 run 标为 orphan）。
- V1 评委场景 S1（匿名真实生成并打 tag v1）、S2（故障修复轮次可见，失败分支可预览，main 不变）、S3（从 v1 增量生成 v2，可查看 diff、分别预览，回归通过），每个场景写明前提、操作和通过条件。
- README 写明运行条件（现代 Chromium / Firefox，需联网）、部署条件（静态前端 + 代理环境变量）、数据只存本地、已知限制和取舍，以及如何复现 S1–S3。
- 未决事项 1，匿名调用平台 AI：假设 Atoms Cloud 允许匿名调用；用 P1 验证；备选为自建 Serverless 代理（Vercel / Cloudflare Worker），或用户 Key 加录制流回放。
- 未决事项 2，Sandpack 公共 bundler 的可用性与速度：用 P2 实测；备选为自建 bundler 或 esbuild-wasm。
- 未决事项 3，跨域 iframe 内执行断言：通过向模板注入断言 runner 并用 postMessage 通信，需要验证；备选为只做构建和运行时检查，加人工确认。
- 未决事项 4，LightningFS 容量与隐私模式：做配额检测；备选为降级到内存模式并提示导出。
- 未决事项 5，生成应用调用模型代理：需验证受限路由和匿名额度；备选为模拟回复或用户 Key。
- 未决事项 6，模型输出协议的稳定性：用 zod 校验加重试，并统计失败率；备选为改用 JSON 模式。

## User Stories

- 作为评委，我打开公开页面，在不登录、不填 Key 的情况下用示例提示词完成一次真实生成，确认方案卡后看到可预览的应用、全部 pass 的验收记录、tag v1 和真实的 usage 统计。
- 作为用户，我想和产品 Agent 多轮讨论需求，它会告诉我哪些能力平台做不到、有哪些降级方案，并给出我可以编辑的方案卡。
- 作为用户，我说“做一个 AI 聊天应用”，产品 Agent 会让我在模拟回复、真实模型、跨设备同步三档中选择，并说明每档的差别和验收方式。
- 作为用户，生成失败时我能看到每一轮修复的证据和说明；最终失败也不影响已交付的版本，失败分支仍可查看和预览。
- 作为用户，我想在已交付的 v1 上增加功能生成 v2，查看实际 diff，分别预览两个版本，并确认原有功能（回归标准）仍然通过。
- 作为用户，我可以只读预览任意历史 commit，从历史版本开新分支，或把当前版本恢复到历史版本，且不会丢失历史。
- 作为用户，我可以配置自己的 OpenAI 兼容接口，用“测试连接”定位 CORS、鉴权、模型名或流式支持的问题。
- 作为用户，刷新页面或流被中断后，我可以从上一阶段继续、重跑本阶段，或查看失败产物。
- 作为用户，我在两个标签页打开同一项目时，第二个标签页会提示项目正在另一个标签页中运行，并进入只读模式。
- 作为新用户，我可以用快速模式、内置示例项目和新手引导快速体验，包括复现故障的示例。
- 作为用户，我能看到每个 run 和每个阶段的 Token、成本和耗时（TTFT 和总时长），没有来源的数据会标为未知或估算。

## Task Breakdown

| ID | Task | Assignee | Status | Deps |
|----|------|----------|--------|------|
| T1 | P0-P1 可行性验证：在公开部署地址、匿名、无本地 Key 的条件下，通过 /api/llm 完成一次真实流式调用；不通过则切换到自建代理方案 | Mike | in_progress |  |
| T2 | P0-P2 可行性验证：用固定多文件 React 项目跑通写文件 → commit → Sandpack 预览 → 注入真实错误并采集 → 恢复上一个可用版本（不接 Agent） | Mike | done |  |
| T3 | 平台基础：三栏 SPA 与错误边界、Dexie schema、LLM Gateway Client（builtin/custom、错误分类、自定义接口测试连接）、编排器状态机与检查点 | Mike | done | T1,T2 |
| T4 | 工程师 Agent 与 ChangeSet 协议：解析 <file> 块、内存暂存、白名单校验、一次性写入候选分支并 commit、中断处理 | Mike | done | T3 |
| T5 | 机器验收与修复循环：构建/运行检查、断言 DSL runner（postMessage）、验收记录、3 次修复预算、环境退避重试、过期事件过滤、通过后 fast-forward main 打 tag、失败转 failed 分支 | Mike | done | T4 |
| T6 | 产品构思：capabilities.json、产品 Agent 五步工作方式、方案卡编辑与修订号、AI 聊天应用三档示例 | Mike | done | T5 |
| T7 | 验收标准生成（AcceptanceSpec）、架构师 Agent（ArchSpec）与 plan_change_request 流程 | Mike | done | T6 |
| T8 | 验证生成应用模型代理受限路由与匿名额度，确定降级策略（模拟回复 / 用户 Key） | Mike | done | T1,T7 |
| T9 | 路线图与增量版本：current 指针、基于已交付 tag 增量修改、回归标准与新标准一起跑、版本 diff | Mike | done | T7 |
| T10 | 快速模式：采用能力清单默认值，并在方案卡上标出自动采用的默认值 | Mike | done | T7 |
| T11 | 协作时间线、三类输出流展示、Token/成本/耗时统计（usage 优先，缺失时标未知） | Mike | done | T9 |
| T12 | Git 面板、文件树和代码查看：预览历史 commit、开分支、revert 恢复、一致性检查、commit 与 run 对账、多标签页锁 | Mike | done | T9 |
| T13 | 内置示例项目（含故障复现示例、录制流回放）与新手引导、示例提示词 | Mike | done | T10,T11,T12 |
| T14 | 部署：静态前端 + /api/llm Edge Function（模型白名单、速率限制、匿名额度、超时、生成应用受限路由） | Mike | blocked | T8,T13 |
| T15 | 编写 README：运行与部署条件、本地数据说明、已知限制与取舍、S1–S3 复现步骤、未决事项 | Mike | done | T14 |
| T16 | Release V1 验收：在公开地址跑通评委场景 S1、S2、S3，并核对 V1 验收清单 | Mike | in_progress | T15 |
| T17 | Release V2：在线编辑与导出 ZIP，功能已实现在本地分支，正式验收待完成 | Mike | in_progress | T16 |
| T18a | Release V3 圈选修改：当前预览定位 JSX、受限 ChangeSet、候选验收与失败可预览 | Mike | done（本地） | T17 |
| T18b | Release V3 GitHub 推送：指定用户仓库与分支，校验授权与冲突保护 | Mike | pending | T17 |
| T18c | Release V3 云端分享：授权发布固定快照，隔离预览、访问控制与撤销 | Mike | pending | T17 |
| T19 | GitHub 仓库：推送到已有仓库 https://github.com/mhn0207/atmos-agent ，用 github_publish.py 在临时克隆中同步并合并后只推 main、不推 tag，Token 不落盘；README 补充版本迭代说明；用户已确认 .wiki.md 与 app/start_app_v2.sh 一起推送；已推送，远端 main=c7f6217246e2c46ee64f5b64e3de7b276f5ea71d | Alex | done |  |

## Progress Log

- 2026-11-30：首版本地 Demo 增加无 Key 的成功筛选回放和安装锁文件。生产构建用 Chromium 与真实 Sandpack 验证了初次交付、三轮失败、同项目成功增量、版本差异、两版预览和 ZIP 下载。修复候选验收覆盖已交付应用数据的问题；在真实浏览器里确认原待办在失败和交付后仍可用，两个新项目的数据互相隔离。圈选入口和失败保护也用本地 SSE 替身复测通过。正式公开发布及真实模型验收仍单独跟踪。
- 2026-11-30：从平台 V2 提交 `609f58b` 开发 V3 圈选。Chromium 与真实跨域 Sandpack 验证了高亮、源码定位、候选渲染、成功交付、失败回退和双标签页只读。圈选模型使用本地 SSE 替身。真实模型和公开部署待验收，GitHub 推送与云端分享已定义各自的授权边界和验收条件。

- 2026-11-29 Alex：完成 FuncSea 初始化（READY），建表 llm_quotas；实现 /api/v1/llm/chat、/app-chat、/status（白名单、分钟限流、每日额度、30s/180s 超时、429 Retry-After）。
- 2026-11-29 Alex：P1 在服务端以匿名、无 Key 请求验证：claude-opus-4.6 流式 delta + usage 正常，/app-chat（deepseek-v4-flash）正常，白名单拒绝正常；公开地址复测待发布后进行。
- 2026-11-29 Alex：T3–T13 已实现（Dexie、LLM 客户端、编排器状态机与检查点、ChangeSet 协议、Sandpack runner+DSL、3 轮修复、candidate/failed/tag、产品/验收/架构师 Agent 与 change request、增量与回归、快速模式、时间线与统计、Git/文件树/代码/diff、对账、Web Locks、内置示例与故障回放、引导）。
- 2026-11-29 Alex：T15 README 完成；tsc、lint、build 通过；首页渲染检查通过。T2/T14/T16（浏览器端 P2 链路实测、公开部署、S1–S3 实测）尚未完成，待发布后实测。
- 2026-11-29 Alex：P2、S2 无头实测全部通过；S1 真实模型完成 5 次调用后，因平台网关持续凭证错误被中断；S3 和 /app-chat 未验证；已增加上游模型名展示、reload 限制标注和鉴权错误退避重试；T14 需要用户 Publish。
- 2026-11-29 Alex：T19 新增发布脚本 app/backend/scripts/github_publish.py，补全 .gitignore 和 README；Git 目录只读，无法手动提交。
- 2026-11-29 Alex：T19 被阻塞：Git 目录只读（平台自动提交），没法手动提交；已用本地裸仓库验证脚本推送成功（main + tag，含 LFS）；运行环境读不到 GITHUB_TOKEN，因此还没推送到 GitHub。
- 2026-11-29 Alex：T19 改为推送到已有仓库 mhn0207/atmos-agent（远端 main=3021bfa，只有 LICENSE，公开可读）；dry-run 成功（合并后将推送 0bc5d37，只推 main、不推 tag）；读不到 GITHUB_TOKEN，因此还没推送。
- 2026-11-29 Alex：网关仍返回 code=auth（claude-opus-4.6 与 /app-chat 各探测 1 次），S1/S3 复测阻塞；平台修复：runner 中止残留请求、click 等待按钮可用、未声明依赖提交前拦截并按 import 自动装白名单包、工程师/验收提示约束状态与 id 生成、凭证错误归为 auth 不计修复轮次；DSL 回归 4/4、P2 8/8、S2 全部通过，tsc/lint/build 通过。
- 2026-11-29 Alex：T19 完成：GITHUB_TOKEN 已注入（fine-grained，push=true）；先 dry-run，再正式推送 main 到 mhn0207/atmos-agent（3021bfa..c7f6217，合并保留 LICENSE，无 force、无 tag）；全新克隆核对：222 个文件，含 README、app/frontend、app/backend、.wiki.md、app/start_app_v2.sh，没有 node_modules、dist、.env*，也没有 Token 字符串。
- 2026-11-29 Alex：网关根因查明：FuncSea 状态 READY，AI Key 和 Base URL 都已注入；用同一 Key 直接请求上游（SDK 和 curl 各 1 次最小请求），均返回 403 code=insufficient_ai_balance，即 AI 余额耗尽，不是凭证失效。llm_proxy 已改为识别余额错误：返回 code=quota、提示充值，不做鉴权重试（py_compile 通过，/chat 实测返回 quota）。S1/S3 需要用户充值 Cloud & AI Wallet 后才能重跑；因 S1/S3 未通过，本轮未推送 GitHub。
- 2026-11-29 Alex：新增 LLM_PROVIDER 开关；/status 显示 provider；前端显示提供方与实际模型；README 已改正「凭证错误」的旧说法。
- 2026-11-29 Alex：接入中转站（relay）provider：
  - 用 httpx 请求 Anthropic Messages SSE 接口；auto 模式下中转站优先，再到平台网关；LLM_PROVIDER 新增 relay。
  - /status 显示 relay_configured（只显示是/否）；前端显示「中转站」。
  - 离线单测（URL 拼接、消息转换、SSE 解析、错误分类）、py_compile、tsc、lint、build 都通过。
  - shell 和后端进程里都读不到 RELAY_*，所以 S1/S3 没跑，也没推送；等用户配置 RELAY_* 并重启后端后再验证。
- 2026-11-29 Alex：relay 新增 RELAY_PROTOCOL=openai|anthropic，默认 openai（走 {base}/chat/completions，带 include_usage，Bearer 鉴权）；anthropic 实现保留；RELAY_MODEL 不设默认值。前端自定义接口新增本机/内网地址检测，测试连接时提示混合内容、PNA/LNA 和 CORS 限制。离线单测、py_compile、tsc、lint、build 都通过。环境变量里没有 RELAY_*、ANTHROPIC_*、DEEPSEEK_*。用户的中转站是本机 127.0.0.1，云端连不上，所以 S1/S3 没跑，也没推送。
- 2026-11-29 Alex：用户取消此前的第三方免费模型方案：相关 provider、Key 读取、模型白名单、错误分类和文案已全部删除。LLM_PROVIDER 只保留 auto|relay|platform，auto 顺序为 relay（配置齐全时）→ platform；/status 只保留 relay 字段。方案改为「中转站（用户自有，默认 OpenAI 协议）+ 平台内置 AI」；浏览器直连的自定义接口和本机地址诊断保留。没有连接本机，没跑 S1/S3，也没推送。
- 2026-11-29 Alex：模型设置新增预设「本机中转站（OpenAI 协议）」（127.0.0.1:3065/v1 + cn-flash，Key 由用户填写，只存 IndexedDB），保存后所有 Agent 默认使用它，顶栏显示「本机中转站 · cn-flash」；测试连接失败时列出需要的 CORS 响应头；本机中转站模式下方案卡默认选「模拟回复」档并附提示。没有连接本机，没推送。
