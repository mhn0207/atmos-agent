---
last_updated: 2026-11-29T12:58:34Z
status: active
---

# Project Context

## Project Overview

本项目修订 Atoms Demo 开发挑战方案，目标是交付一个可公开访问、免注册、数据只存在本地的浏览器内 AI 应用生成平台，并给出可指导开发、拆分任务和验收的技术方案。核心体验保持不变：用户先与产品 Agent 多轮构思，得到可编辑的方案卡，确认后由编排器按“产品（验收标准）→ 架构师 → 工程师 → 测试 → 交付总结”的顺序推进。工程师以流式方式生成多文件 React 应用，平台用 Sandpack 在浏览器内预览，测试 Agent 用构建、运行时和 DOM 断言逐条验收，失败时最多自愈修复 3 轮。版本由 isomorphic-git + LightningFS 在浏览器内管理，用候选分支、失败分支、tag 和 main 指针交付，并支持基于已交付版本的增量开发。本次修订补齐六部分：平台自身与生成应用两层技术选型及调用链；共享能力清单驱动的产品 Agent 构思与可行性判断（以 AI 聊天应用三档为例）；“打开即用”的内置模型如何落到同源 Edge Function 代理；编排器状态机执行流程；三层验收与自愈规则；浏览器 Git 版本交付与恢复机制。任务顺序调整为先做 P1/P2 可行性验证，再按依赖推进，并以 S1–S3 三个评委场景验收 Release V1。

**Scenario**: ai_chatbot

## Key Decisions

| Date | Decision | By | Rationale |
|------|----------|-----|-----------|
| 2026-11-29 | LLM 选型：默认使用平台内置 AI，代码生成模型为 claude-opus-4.6（Claude 系列），前端只能从服务端 MODEL_ALLOWLIST 中选择；同时支持自定义 OpenAI 兼容接口。 | Mike | 实现“打开即用”且不暴露平台凭证；自定义接口为额度不足或匿名不可用时提供退路。 |
| 2026-11-29 | 内置 AI 通过同源 /api/llm（Atoms Cloud Edge Function）转发到平台 AI 网关。凭证只存在服务端环境变量中，匿名访问按 IP / 浏览器指纹做速率限制并设每日额度。 | Mike | 满足公开地址、未登录、无本地 Key 的真实调用需求，同时控制成本、防止滥用。 |
| 2026-11-29 | 保留两阶段流程：先构思并确认方案卡，再执行“产品→架构师→工程师→测试→交付总结”；另提供快速模式，跳过构思和确认，采用能力清单默认值并在方案卡上标出。 | Mike | 先对齐需求再生成，减少返工；快速模式满足快速体验，同时验收、版本和失败规则保持一致。 |
| 2026-11-29 | 平台自身技术栈：React+TS+Vite SPA、Dexie（IndexedDB）存元数据、isomorphic-git+LightningFS 管理代码（每个项目一个仓库）、Sandpack 跨域 iframe 预览。 | Mike | 构建、预览、Git、存储全部在浏览器内完成，无需后端；只有模型调用依赖代理或自定义端点。 |
| 2026-11-29 | LLM Gateway Client 统一为浏览器内的 OpenAI 兼容流式客户端，提供 builtin 和 custom 两种 provider。错误归类为 rate_limit / quota / timeout / network / auth / server，是否重试由编排器决定。 | Mike | 统一流式与 usage 处理，错误分类后可以执行一致的重试与提示策略。 |
| 2026-11-29 | Agent 编排器是浏览器内的显式状态机（纯 TS reducer + 持久化 run 记录），也是唯一推动流程的角色。Agent 只返回经 zod 校验的结构化输出；校验失败时带错误信息重试一次，再失败按环境或模型失败处理。 | Mike | 流程可预测、可持久化、可恢复，避免 Agent 自行推进造成状态混乱。 |
| 2026-11-29 | run 状态定义为 drafting、awaiting_confirmation、running(stage)、awaiting_preview、needs_fix、delivered、failed、cancelled、interrupted。每个阶段完成后写检查点，刷新后可选择继续、重跑本阶段或查看失败产物。 | Mike | 明确的状态和检查点支撑刷新恢复与对账。 |
| 2026-11-29 | 生成应用 V1 使用固定模板：/package.json、/index.html、/src/main.tsx、/src/App.tsx、/src/components/*、/src/lib/*、/src/styles.css、可选 /src/data/*。禁止新增构建配置文件；依赖只允许使用白名单中的包（react、react-dom、lucide-react、clsx、date-fns、zustand、uuid、recharts 等）。 | Mike | 保证 Sandpack 稳定构建，降低生成失败率；白名单外的依赖由架构师在方案卡上标为待验证，默认拒绝。 |
| 2026-11-29 | 产品 Agent 和架构师 Agent 共享能力清单 capabilities.json（运行环境、模板、存储、依赖白名单、外部服务、密钥处理、部署能力），注入两者的 system prompt。 | Mike | 构思阶段就能判断可行性，避免承诺平台无法交付的能力。 |
| 2026-11-29 | 产品 Agent 按五步工作：提取需求与歧义；初判技术需求；普通细节用默认值，只对成本、凭证、外部账号、部署、首版取舍提问；输出带修订号的方案卡；生成逐条可验证的验收标准。架构师无法兑现时返回 plan_change_request，用户确认后才继续。 | Mike | 把可行性职责前移到构思阶段，执行时只读取用户确认的那个修订号。 |
| 2026-11-29 | AI 聊天应用示例分三档：(a) 模拟回复 + localStorage；(b) 通过生成应用模型代理或用户自填 Key 调用真实模型（待验证）；(c) 跨设备同步，V1 不支持，降级为导出 / 导入 JSON。每档分别写明技术方案、依赖和验收标准。 | Mike | 用同一句需求说明能力边界和降级路径。 |
| 2026-11-29 | 生成应用如需调用真实模型，走同一个 Edge Function 的受限路由，带匿名额度，状态为待验证。验证不成立时，降级为模拟回复或由用户在生成的应用中自填 Key。 | Mike | AI 类生成应用可以真实可用，同时把风险隔离在受限路由内。 |
| 2026-11-29 | 工程师输出协议使用带边界标记的块 <file op="create|update|delete" path="...">，V1 只输出完整文件、不用 patch。块闭合后进入内存暂存，整个 ChangeSet 校验通过（路径与依赖均在白名单内）后一次性写入并 commit；中断时一律不提交，run 标为 interrupted。 | Mike | 避免把半成品写入工作区，保证每个 commit 都是完整快照。 |
| 2026-11-29 | 验收分三层：构建成功（Sandpack 报告 done 且无编译错误）、页面可运行（挂载后 5 秒内无未捕获异常或 console.error，且根节点非空）、功能通过（断言 DSL 全部通过或人工项已确认）。断言 DSL 由测试 Agent 生成，支持 type / click / expectText / reload 等受限动作。 | Mike | 验收标准可机器执行、可复现，并能直接作为修复证据。 |
| 2026-11-29 | 修复预算：初次生成不计入，之后最多修复 3 次，构建、运行、功能失败共用预算，每轮修复后重跑全部检查。环境问题（429、5xx、网络、bundler/CDN）不消耗预算，指数退避重试 2 次后暂停 run；额度用完和 401 直接提示用户，不重试。 | Mike | 区分代码问题与环境问题，避免环境故障耗尽修复预算。 |
| 2026-11-29 | 所有预览和测试事件都带 runId + commitSha + previewSessionId，与当前预期不一致的事件直接丢弃。 | Mike | 防止迟到事件误触发修复或误判验收。 |
| 2026-11-29 | Git 交付规则：每次生成或修改都从 main 建立 candidate/<version>/<runId> 分支；验收通过后 fast-forward main 并打 tag vN；失败则重命名为 failed/<version>/<runId>，main 保持不变。提交信息格式为 <stage>(<version>): <summary> [run:<runId>]。 | Mike | 失败不影响当前可用版本，失败产物可追溯、可预览。 |
| 2026-11-29 | 方案、验收标准、架构和验收报告写入仓库 .atoms/（plan.json、acceptance.json、arch.json、reports/<runId>.json）；会话、run 状态、检查点、用量、锁、设置和自定义 Key 存 IndexedDB。 | Mike | 版本内容随 commit 一起保存；运行态数据独立存储，便于对账。 |
| 2026-11-29 | 区分三种历史操作：预览历史 commit（只读）；从历史版本开分支（新建 branch/*）；恢复到历史版本（在 main 上新建 revert commit，不改写历史、不删除 tag）。 | Mike | 语义清晰，避免误删已交付版本。 |
| 2026-11-29 | 多标签页并发控制：用 Web Locks 按项目 id 加独占锁，配合 BroadcastChannel 通知，第二个标签页进入只读模式；不支持 Web Locks 的浏览器降级为 IndexedDB 租约锁（带心跳和超时）。 | Mike | 防止两个标签页同时写同一个仓库和 run 状态。 |
| 2026-11-29 | Token 优先使用接口返回的 usage（stream_options.include_usage），没有时标为“未知”或明确标“估算”；成本 = usage × 已确认费率，费率缺失时显示未知；耗时统计 run 墙钟时间及每次调用的 TTFT 和时长，修复调用按 run 累加并分阶段汇总。 | Mike | 统计数据可信，不展示无来源的估值。 |
| 2026-11-29 | 输出流区分三类：代码流、阶段进度、推理摘要。推理摘要只在服务商返回 reasoning 字段时展示。 | Mike | 界面信息分层，不伪造推理内容。 |
| 2026-11-29 | 任务顺序：先并行做可行性验证 P1（匿名真实流式调用）和 P2（写文件→commit→预览→注入错误→恢复），两条都通过后再按依赖推进。 | Mike | 先排除最大的技术风险，再投入 Agent 开发。 |
| 2026-11-29 | 区分两套版本：平台发布版本叫 Release V1 / V2 / V3；用户生成项目的版本用 tag v1 / v2 / v3。Release V1 = 核心闭环 + Git + 文件树和代码查看；V2 = 在线编辑 + 导出 ZIP；V3 = 圈选修改 + GitHub 推送 + 云端分享。 | Mike | 避免两套版本号混淆，明确各版本的范围边界。 |
| 2026-11-29 | 样式库、普通组件、动画、代码高亮库等可逆选择延后到实现阶段决定。 | Mike | 不影响架构，没有必要提前锁定。 |

## Constraints

- 平台无注册、无自有后端；项目数据只存在当前浏览器（IndexedDB / LightningFS）。
- 隐私：平台模型凭证只存在服务端环境变量中，不下发到前端；自定义 Key 只保存在本地 IndexedDB 设置中，并明确提示风险。
- 延迟：内置模型首 token 超时 30 秒，总时长上限 180 秒；页面可运行判定窗口为挂载后 5 秒；模拟回复档要求 2 秒内显示。
- 成本：匿名访问按 IP / 浏览器指纹做速率限制并设每日额度；限流返回 429 + Retry-After，额度用完时提示“稍后重试 / 改用自定义 Key”。
- 需要联网：模型代理和 Sandpack 公共 bundler CDN 都依赖网络，npm 依赖首次解析较慢。
- LightningFS 容量受浏览器配额限制，隐私模式下可能不可用；isomorphic-git 没有 merge 冲突 UI，V1 不做 merge。
- 自定义 Base URL 必须支持 CORS（Access-Control-Allow-Origin，并允许 Authorization 头）。
- 生成应用只能使用固定模板结构和依赖白名单，禁止新增构建配置文件；白名单外的依赖默认拒绝。
- 生成应用不能交付独立后端、数据库、真实登录、跨设备同步或支付；这些需要用户身份、云端存储、密钥托管和支付账号，推迟到 V3 及以后。
- 生成应用的外部服务只允许无需密钥且支持 CORS 的公开 API、模拟数据，或平台的生成应用模型代理（待验证）。
- 工程师 V1 只输出完整文件，不使用 patch；只有完整且校验通过的 ChangeSet 才会写入并 commit。
- 修复最多 3 次；环境问题自动重试 2 次，不消耗修复预算；结构化输出校验失败时重试 1 次。
- 部署形态：静态前端 + 一个模型代理 Edge Function，环境变量包括 LLM_API_KEY、LLM_BASE_URL、MODEL_ALLOWLIST、RATE_LIMIT。
- S1 评委场景必须走真实模型调用；内置示例和录制流回放只用于快速体验和复现故障。

