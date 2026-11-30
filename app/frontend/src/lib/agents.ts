import { z } from 'zod';
import { CAPABILITIES_JSON } from './capabilities';
import type { FileMap } from './gitws';
import { appFiles } from './gitws';

/* ---------------- Schemas ---------------- */

export const PlanSchema = z.object({
  title: z.string().min(1),
  goal: z.string().min(1),
  users: z.string().default(''),
  flows: z.array(z.string()).default([]),
  scope: z.array(z.string()).min(1),
  outOfScope: z.array(z.string()).default([]),
  techSummary: z.string().default(''),
  dependencies: z.array(z.string()).default([]),
  pendingVerification: z.array(z.string()).default([]),
  roadmap: z.array(z.object({ version: z.string(), goal: z.string() })).default([]),
  acceptanceApproach: z.string().default(''),
  decisions: z.array(z.object({ question: z.string(), choice: z.string(), impact: z.string().default('') })).default([]),
  autoDefaults: z.array(z.string()).default([]),
});
export type PlanSpec = z.infer<typeof PlanSchema>;

export const IdeationSchema = z.object({
  reply: z.string().min(1),
  options: z.array(z.object({ label: z.string(), impact: z.string().default('') })).default([]),
  ready: z.boolean().default(false),
  plan: PlanSchema.nullish(),
});
export type IdeationOutput = z.infer<typeof IdeationSchema>;

const StepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('type'), target: z.string(), value: z.string() }),
  z.object({ action: z.literal('click'), target: z.string() }),
  z.object({ action: z.literal('expectText'), target: z.string().optional(), text: z.string() }),
  z.object({ action: z.literal('expectVisible'), target: z.string() }),
  z.object({ action: z.literal('expectCount'), target: z.string(), count: z.number() }),
  z.object({ action: z.literal('reload') }),
  z.object({ action: z.literal('wait'), ms: z.number() }),
]);

export const CriterionSchema = z.object({
  id: z.string(),
  title: z.string(),
  method: z.enum(['auto_dom', 'manual']),
  required: z.boolean().default(true),
  regression: z.boolean().default(false),
  steps: z.array(StepSchema).default([]),
  manualHow: z.string().optional(),
  testids: z.array(z.string()).default([]),
});
export type Criterion = z.infer<typeof CriterionSchema>;
export const RuleReplacementSchema = z.object({ criterion: CriterionSchema, impact: z.string().min(1) });
export const AcceptanceSchema = z.object({ criteria: z.array(CriterionSchema), replacements: z.array(RuleReplacementSchema).default([]) });

export const ArchSchema = z.object({
  feasible: z.boolean(),
  changeRequest: z.object({ reason: z.string(), impact: z.string(), options: z.array(z.string()) }).nullish(),
  files: z.array(z.object({ path: z.string(), purpose: z.string() })).default([]),
  dependencies: z.array(z.string()).default([]),
  dataModel: z.string().default(''),
  storage: z.string().default(''),
  interfaces: z.string().default(''),
  notes: z.string().default(''),
});
export type ArchSpec = z.infer<typeof ArchSchema>;

/* ---------------- JSON helpers ---------------- */

export function extractJson(text: string): unknown {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('输出中没有 JSON 对象');
  return JSON.parse(t.slice(s, e + 1));
}

export function parseWith<T>(schema: z.ZodType<T>, text: string): T {
  const raw = extractJson(text);
  const r = schema.safeParse(raw);
  if (!r.success) throw new Error(r.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}

/* ---------------- Prompts ---------------- */

const CAP = `\n\n## 平台能力清单（capabilities.json，产品与架构师共享）\n${CAPABILITIES_JSON}`;

const PLAN_SHAPE = `{"title":"应用名","goal":"产品目标","users":"目标用户","flows":["核心流程步骤"],"scope":["首版必须功能，每条可验证"],"outOfScope":["首版不做"],"techSummary":"技术方案摘要（运行环境/数据存储/外部服务）","dependencies":["关键依赖，如 localStorage、zustand、平台模型代理"],"pendingVerification":["待验证项"],"roadmap":[{"version":"v2","goal":"..."}],"acceptanceApproach":"验收方式摘要","decisions":[{"question":"产品决策","choice":"选择","impact":"对范围与验收的影响"}],"autoDefaults":["自动采用的默认值"]}`;

export const LOCAL_RELAY_APP_NOTE = '当前 Agent 使用本机中转站；生成应用的真实模型调用走云端 /app-chat，访问不到你本机的中转站，因此 AI 回复类功能默认采用“模拟回复”档。';

export function productIdeationPrompt(fast: boolean, localRelay = false) {
  return `你是 Atoms Demo 的产品 Agent，用中文与用户多轮构思一个可在浏览器内生成并预览的 React 应用。
按以下顺序工作：
1. 从对话中提取目标用户、核心使用流程、必须功能、首版交付结果，并标出歧义。
2. 对影响产品体验的技术需求做初判：数据是否跨设备同步、回复是否来自真实模型、是否需要登录、文件是否长期云端保存。这些是产品决策，会改变首版范围和验收条件；对照能力清单判断能否交付。
3. 普通实现细节直接给合理默认值（写入 autoDefaults）。只有涉及成本、凭证、外部账号、部署方式或首版取舍时才提问，并说明不同答案的差别。每轮最多问 1 个问题，问题以 options 给出 2-4 个选项，每个选项写明 impact。
4. 信息足够时输出完整方案卡 plan，并把 ready 设为 true。
5. 平台做不到的能力（登录、跨设备同步、支付、独立后端、需密钥的服务）必须明确告诉用户，并给出降级选项（如导出/导入 JSON、模拟数据、平台模型代理、最终用户自填 Key）。

示例：用户说“做一个 AI 聊天应用”时，应让用户在三档中选择：
- 模拟回复：本地规则回复 + localStorage 历史；验收=发送消息、展示回复、刷新后保留历史。
- 真实模型：生成应用调用平台模型代理（/src/lib/atomsAi.ts 的 chat()，小模型、匿名额度，待验证）；凭证由平台服务端持有；接口失败时界面显示错误与重试；验收额外要求界面展示 request_id 与 model，证明回复来自真实请求。
- 跨设备同步：需要用户身份与云端存储，V1 不支持，降级为导出/导入 JSON，并放入路线图。
${localRelay ? `\n【本机中转站模式】${LOCAL_RELAY_APP_NOTE}涉及 AI 回复时，方案卡默认选择“模拟回复”档（写入 autoDefaults），并在 reply 中原样附上这句提示；“真实模型”档仅作为可选项说明。` : ''}
${fast ? '\n当前是【快速模式】：不要提问，直接采用能力清单默认值输出 ready=true 的完整 plan，并把所有自动决定写进 autoDefaults。' : ''}

只输出一个 JSON 对象（不要其他文字）：
{"reply":"给用户看的中文回复（简洁，可含问题）","options":[{"label":"选项","impact":"差别"}],"ready":false,"plan":null 或 ${PLAN_SHAPE}}
首版范围控制在 3-6 条可验证功能，路线图给出 v2/v3。${CAP}`;
}

export function acceptancePrompt(plan: PlanSpec, prior: Criterion[] | null, goal: string) {
  return `你是 Atoms Demo 的产品 Agent（验收标准阶段）。把已确认的方案细化为逐条可机器验证的验收标准。
规则：
- 构建成功与页面可运行由平台自动检查，不要重复列出。
- 每条功能标准优先用 auto_dom，steps 使用受限 DSL：
  {"action":"type","target":"testid:xxx","value":"..."} / {"action":"click","target":"testid:xxx"} / {"action":"expectText","target":"testid:xxx","text":"..."} / {"action":"expectVisible","target":"testid:xxx"} / {"action":"expectCount","target":"testid:item","count":2} / {"action":"reload"} / {"action":"wait","ms":500}
- target 统一使用 testid:名称（kebab-case），把该标准用到的 testid 列入 testids，工程师会按此添加 data-testid。
- 每次测试开始前 localStorage 会被清空，页面从初始状态开始；测试之间互不依赖，每条标准自带完整前置步骤。
- reload 用于验证刷新后数据保留（localStorage）。
- 涉及真实模型回复等不确定内容时，只断言稳定元素，不要断言具体文字。真实模型请求可能因额度或网关失败，auto_dom 步骤只验证发送后立即可观测的结果（用户消息出现、输入框清空、刷新后历史保留）；“回复下方显示 request_id/模型名”“失败时显示错误并可重试”这类依赖外部结果的标准用 method=manual（required=false），写清人工确认方法。
- 断言必须在 5 秒内可观测：runner 的 wait 单步最多 5 秒，expectVisible / expectText 各最多等 5 秒，整轮断言上限 120 秒。不要写需要真实等待超过 3 秒才能出现的结果，例如倒计时结束、动画播完、网络请求返回。这类功能只断言初始稳定状态和点击后立即发生的变化，其余写成 method=manual 并说明人工确认方法。
- 被断言的元素必须常驻渲染、只切换可见性；不要假设元素会在状态变化时才挂载。工程师会按“常驻 DOM + 切换可见性”实现，标准也应按此书写。
- 在 click / type 与后续断言之间加 {"action":"wait","ms":300}，不要依赖 expectVisible 自带的 5 秒兜底去等待状态更新。
- 每条 auto_dom 标准的步骤总数控制在 6 步以内，避免单条标准超时。
- 每条测试开始前，进行中的网络请求会被中止。
- 无法自动断言的写 method=manual、steps=[]、manualHow 说明人工如何确认；手动项默认 required=false。
- id 形如 AC-1、AC-2。数量 3-7 条。
${prior ? `\n这是增量版本。目标：${goal}\n系统会原样继承旧标准。criteria 只输出新增规则，使用未占用的 ID。若新目标明确改变旧行为，另外输出 replacements=[{"criterion":完整新规则但使用旧ID,"impact":"旧行为如何变化"}]，等待用户确认。旧规则：\n${JSON.stringify(prior)}` : ''}

已确认方案：
${JSON.stringify(plan)}

只输出 JSON：{"criteria":[{"id":"AC-1","title":"...","method":"auto_dom","required":true,"regression":false,"testids":["..."],"steps":[...]}]}`;
}

export function architectPrompt(plan: PlanSpec, criteria: Criterion[], files: FileMap | null, goal: string) {
  return `你是 Atoms Demo 的架构师 Agent。在平台能力清单范围内，为已确认方案确定文件结构、依赖、接口、数据方案和运行方式。
- 只能使用模板允许的路径和依赖白名单；不要新增构建配置文件。/src/lib/atomsAi.ts 由平台提供（导出 chat(messages, onDelta) 返回 {content, requestId, model, usage}），需要真实模型时直接 import，不要列入 files 让工程师重写。
- 如果当前环境无法兑现已确认的功能（例如需要登录、云端同步、支付、带密钥的第三方服务），设置 feasible=false，并在 changeRequest 中写 reason、impact 和可行 options，等待用户确认，不要擅自降级。
- 文件数控制在 4-10 个。
${files ? `\n这是增量版本，目标：${goal}。现有文件：${Object.keys(appFiles(files)).join(', ')}。只列出需要新增或修改的文件，并在 notes 中说明如何保证回归标准不被破坏。` : ''}

方案：${JSON.stringify(plan)}
验收标准：${JSON.stringify(criteria.map((c) => ({ id: c.id, title: c.title, testids: c.testids })))}

只输出 JSON：{"feasible":true,"changeRequest":null,"files":[{"path":"/src/App.tsx","purpose":"..."}],"dependencies":["react","react-dom"],"dataModel":"类型与结构","storage":"存储方式与 key","interfaces":"组件/函数接口","notes":"运行方式与注意事项"}${CAP}`;
}

const ENGINEER_RULES = `输出协议（严格遵守）：
- 每个文件一个块：<file op="create" path="/src/App.tsx">完整文件内容</file>；修改已有文件用 op="update" 且给出完整新内容；删除用 <file op="delete" path="/src/x.ts"/>。
- 不要使用 markdown 代码围栏，不要输出 patch/diff，块外只允许最后一个 <summary>一句话变更说明</summary>。
- 首次生成必须包含 /package.json（只含 dependencies，取自白名单）、/src/main.tsx、/src/App.tsx、/src/styles.css。
- /src/main.tsx 固定为：import React from 'react'; import { createRoot } from 'react-dom/client'; import App from './App'; import './styles.css'; createRoot(document.getElementById('root')!).render(<App />);
- TypeScript + React 18 函数组件；样式只用普通 CSS（/src/styles.css 或组件 css），不要 Tailwind；不要引用图片等二进制资源。
- 本地 import 必须指向本次或已有的文件；第三方包只能来自白名单，且每个被 import 的白名单包都必须写进 /package.json 的 dependencies。
- 生成 id 用 crypto.randomUUID?.() ?? (Date.now().toString(36) + Math.random().toString(36).slice(2))，不要为此引入 uuid 等包。
- 状态约束（平台验收会在同一页面中重新挂载 App 来模拟刷新，模块级变量不会重置）：会话状态放在组件内（useState/useReducer），初始值在挂载时从 localStorage 读取；不要用模块级可变变量或模块级 store 保存“请求中”、消息列表等状态。
- 表单：输入框用受控组件（value + onChange）；提交/发送按钮的 disabled 只取决于“输入是否为空”和“本组件当前是否有请求进行中”；请求进行中的标志必须在 finally 中复位，请求失败时显示错误且按钮恢复可用。
- 验收标准中列出的每个 testid 都要以 data-testid 精确出现在对应元素上（输入框放在 input/textarea 本身，按钮放在 button 上，列表项每项一个）。
- 被验收标准断言的元素必须常驻渲染，只通过 className / hidden / aria-hidden / style 切换可见性；不要用 {condition && <div/>} 这类条件挂载，否则断言可能看不到元素。
- 不要设计需要真实等待数秒才出现的结果（倒计时结束、动画结束、请求返回）作为被断言的唯一证据；如需这类功能，元素仍应常驻并切换内容或可见性。
- localStorage 读写需 try/catch，JSON 解析失败时回退默认值。
- 不要 console.error，不要留 TODO。界面文案用中文，界面整洁美观。`;

export function engineerPrompt() {
  return `你是 Atoms Demo 的工程师 Agent，根据方案、验收标准与架构输出多文件 React 应用的 ChangeSet。\n${ENGINEER_RULES}`;
}

export function engineerTask(plan: PlanSpec, criteria: Criterion[], arch: ArchSpec, files: FileMap | null, goal: string) {
  const existing = files ? Object.entries(appFiles(files)).map(([p, c]) => `<existing path="${p}">\n${c}\n</existing>`).join('\n') : '（空仓库，首次生成）';
  return `目标：${goal}\n\n方案：${JSON.stringify(plan)}\n\n验收标准：${JSON.stringify(criteria)}\n\n架构：${JSON.stringify(arch)}\n\n现有文件：\n${existing}\n\n请输出 ChangeSet。`;
}

export function fixTask(round: number, evidence: string, files: FileMap, criteria: Criterion[]) {
  const existing = Object.entries(appFiles(files)).map(([p, c]) => `<existing path="${p}">\n${c}\n</existing>`).join('\n');
  return `第 ${round}/3 轮修复。上一版本未通过检查，证据如下：\n${evidence}\n\n验收标准：${JSON.stringify(criteria)}\n\n当前文件：\n${existing}\n\n只输出需要变更的文件（op="update"/"create"/"delete"，完整内容），修复问题且不破坏其他标准。`;
}

export function protocolRetry(errors: string[]) {
  return `你上一次的 ChangeSet 未通过平台校验：\n- ${errors.join('\n- ')}\n请修正后重新输出完整 ChangeSet（遵守输出协议）。`;
}
