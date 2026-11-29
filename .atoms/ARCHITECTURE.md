# Architecture

## 总览
- 平台（Atoms Demo）= 静态 React SPA（app/frontend）+ FuncSea 后端（app/backend，FastAPI），后端只负责模型代理。
- 构建、预览、Git、项目存储全部在浏览器内完成；模型调用走同源 `/api/v1/llm/*`，平台凭证只存在于服务端环境变量 APP_AI_KEY / APP_AI_BASE_URL。

## 调用链
用户输入 → ChatPanel → orchestrator.sendIdeation（产品 Agent，IdeationSchema）→ Draft（修订号）→ 确认 → startRun（创建 candidate/vN/runId 分支）
→ 验收标准（AcceptanceSchema）→ 架构师（ArchSchema / changeRequest）→ 工程师（<file op> ChangeSet，整体校验后 commitSnapshot）
→ PreviewPane（Sandpack，注入 /__atoms__/runner.tsx，tag = runId+sha+sessionId）→ bridge（过滤过期事件）→ 验收记录（build/runtime/auto_dom/manual）
→ 通过：报告 commit → main 快进 → tag vN；失败：修复（共用 3 轮）→ 用尽后改名为 failed/vN/runId，main 不变。

手动修改复用候选分支、预览、验收与交付。改动基于打开编辑器时的 main 提交，沿用旧版验收标准作为回归项。失败候选转为 failed 分支，用户可以回到编辑器修改后再提交。ZIP 从选定快照提取应用源码，使用与 Sandpack 相同的依赖白名单版本生成本地启动配置。

圈选修改只在当前已交付快照的 Sandpack 副本中给可定位的 JSX DOM 元素注入源码标记。标记由路径和字符偏移构成，在同一个提交内可重复解析。iframe 回传标记，宿主核对发送窗口、runId、SHA、会话和圈选请求。编排器从当前 main 重新解析选区，给工程师 Agent 提供该 TSX、关联样式与回归标准，并校验 ChangeSet 只更新这些文件。与手动修改共用候选交付入口和旧版验收，回归失败后回到 main，可单独打开失败分支。Git 快照和 ZIP 基于原始源码。

Sandpack 的不同预览可能共用一个 iframe 来源。平台入口在应用加载前为候选和只读历史预览提供临时的 `localStorage` 与 `sessionStorage`，DSL 清理测试状态时不触及已交付应用数据。新项目的当前预览按项目 ID 持久化存储，升级版本时继续使用同一空间。已存在项目的当前预览保留原有数据位置。

## 模块
| 模块 | 文件 | 说明 |
|---|---|---|
| 模型代理 | backend/routers/llm_proxy.py, services/llm_proxy.py | /chat（平台 scope，MODEL_ALLOWLIST，默认模型 claude-opus-4.6）、/app-chat（生成应用 scope，deepseek-v4-flash）、/status；分钟级滑动窗口限流 + llm_quotas 表记每日额度；首 token 30s、总时长 180s；429 时带 Retry-After；SSE 事件：meta/delta/reasoning/usage/error/done |
| LLM 客户端 | src/lib/llm.ts | builtin/custom 两种接入，错误分类，环境错误退避重试 2 次，提供测试连接诊断 |
| 元数据 | src/lib/db.ts（Dexie） | projects, messages, drafts, runs（带检查点）, calls（用量）, records（验收）, events（时间线）, settings |
| Git | src/lib/gitws.ts | 每个项目一个 LightningFS（`atoms-<id>`），提交完整快照，支持快进、tag、恢复提交 |
| 协议 | src/lib/changeset.ts | 解析 + 校验：路径白名单、依赖白名单、本地 import 能否解析、create/update/delete 是否与基线一致 |
| 能力清单 | src/lib/capabilities.ts | 产品与架构师共享同一份 JSON，另提供平台文件 /src/lib/atomsAi.ts |
| 预览 | src/lib/preview.ts, components/atoms/PreviewPane.tsx, lib/bridge.ts | runner 采集错误、执行 DSL；reload 重新挂载 App；独立消息类型处理圈选 |
| 圈选源码定位 | src/lib/visual-edit.ts, lib/selection-runner.ts | 解析 TSX 源码，为预览副本标记 JSX 元素；在 iframe 内高亮、拦截选区点击并回传位置 |
| 编排器 | src/lib/orchestrator.ts | 状态机、检查点续跑、修复预算、交付与失败处理、对账、Git 面板操作 |
| 并发 | src/lib/lock.ts | Web Locks 独占锁；不支持时降级为 localStorage 租约锁；第二个标签页进入只读 |
| 示例 | src/lib/examples.ts | 待办 v1 回放；v2 故障回放依次触发编译错误、运行时错误和断言失败 |

## 仓库内容
.atoms/plan.json、acceptance.json、arch.json、reports/<runId>.json 随 commit 一起保存；提交信息格式为 `<stage>(vN): 摘要 [run:<id>]`。
