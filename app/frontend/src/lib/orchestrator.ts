import { z, type ZodType } from 'zod';
import { liveQuery } from 'dexie';
import {
  AcceptanceSchema, ArchSchema, CriterionSchema, IdeationSchema, LOCAL_RELAY_APP_NOTE, RuleReplacementSchema, acceptancePrompt, architectPrompt, engineerPrompt, engineerTask, fixTask,
  parseWith, productIdeationPrompt, protocolRetry, type ArchSpec, type Criterion, type PlanSpec,
} from './agents';
import { bridge } from './bridge';
import { parseChangeSet, validateChangeSet } from './changeset';
import {
  addEvent, addMessage, db, getLlmSettings, uid, type AcceptanceRecord, type CallRecord, type ChatMessage, type Draft, type Run, type RunEvent, type Stage,
} from './db';
import { REPLAYS, EXAMPLES, TODO_DEFAULT_ACTIVE } from './examples';
import { ATOMS_AI_FILE, CAPABILITIES_JSON, isEditableAppFile } from './capabilities';
import { GitWorkspace, appFiles, applyOps, type FileMap, type FileOp } from './gitws';
import { LlmError, callWithRetry, usesLocalRelay, type ChatMsg } from './llm';
import { useUI } from './store';
import type { PreviewTag } from './preview';
import { selectionContext } from './visual-edit';
import { OPEN_RUN, EXECUTING, admitSupplement, canWriteProject, clearChatDraft, latestRun, pendingSupplements, returnSupplements } from './run-state';

export const MAX_FIX_ROUNDS = 3;
export const RELOAD_LIMITATION = '｜限制：reload 通过卸载并重新挂载 App 模拟刷新，localStorage 保留，但模块级变量不会重置，并非真实页面重载';
export const short = (sha?: string | null) => (sha ? sha.slice(0, 7) : '—');
export const llmEndpoint = () => `${window.location.origin}/api/v1/llm/app-chat`;

class CancelledError extends Error {}
class ProtocolError extends Error {
  constructor(public errors: string[]) { super(errors.join('; ')); }
}

const controllers = new Map<string, AbortController>();
const candidateWrites = new Map<string, Promise<string>>();
const stopping = new Set<string>();
const MAX_VERIFY_RETRIES = 2;
export const isRunActive = (runId: string) => controllers.has(runId);
let writingWorkspace = false;

export const isWorkspaceBusy = () => writingWorkspace || controllers.size > 0 || stopping.size > 0;

async function withWorkspaceWrite<T>(action: () => Promise<T>): Promise<T | undefined> {
  if (isWorkspaceBusy()) return;
  writingWorkspace = true;
  useUI.getState().bumpGit();
  try {
    return await action();
  } finally {
    writingWorkspace = false;
    useUI.getState().bumpGit();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getRun(id: string) {
  const r = await db.runs.get(id);
  if (!r) throw new Error('run 不存在');
  return r;
}
async function patchRun(id: string, p: Partial<Run>) {
  await db.runs.update(id, p);
  return getRun(id);
}
async function activeRun(run: Pick<Run, 'id' | 'planRevision'>) {
  const current = await getRun(run.id);
  if (!EXECUTING.includes(current.status) || current.planRevision !== run.planRevision) throw new CancelledError();
  return current;
}

function updateActiveRun(run: Run, changes: Partial<Run>) {
  return db.transaction('rw', db.runs, async () => {
    await activeRun(run);
    return patchRun(run.id, changes);
  });
}

function addRunEvent(run: Run, event: Pick<RunEvent, 'type' | 'text' | 'agent'>) {
  return db.transaction('rw', [db.runs, db.events], async () => {
    await activeRun(run);
    await addEvent({ ...event, projectId: run.projectId, runId: run.id });
  });
}

function checkpoint(run: Run, stage: Stage, note: string, extra: Partial<Run> = {},
  message?: Pick<ChatMessage, 'agent' | 'content' | 'kind' | 'options'>) {
  return db.transaction('rw', [db.runs, db.events, db.messages, db.projects], async () => {
    const current = await activeRun(run);
    await addEvent({ projectId: run.projectId, runId: run.id, type: 'stage', text: `检查点 · ${note}` });
    const added = message && await addMessage({ ...message, projectId: run.projectId, runId: run.id, role: 'agent' });
    return patchRun(run.id, {
      ...extra, ...(message?.kind === 'change_request' && added ? { changeRequestMessageId: added.id } : {}),
      checkpoints: [...current.checkpoints, { stage, at: Date.now(), note }],
    });
  });
}

async function commitCandidate(run: Run, parent: string | null, files: FileMap, message: string) {
  const write = (async () => {
    await activeRun(run);
    const ws = new GitWorkspace(run.projectId);
    const sha = await ws.commitSnapshot(run.branch, parent, files, message);
    await ws.flush();
    return sha;
  })();
  candidateWrites.set(run.id, write);
  try {
    return await write;
  } finally {
    candidateWrites.delete(run.id);
  }
}
function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new CancelledError('已取消');
}

/* ------------------------------------------------------------------ */
/* Agent 调用                                                          */
/* ------------------------------------------------------------------ */

interface CallCtx { projectId: string; runId: string; stage: string; agent: string; signal?: AbortSignal; replayText?: string; planRevision?: number }

function addCall(ctx: CallCtx, record: Omit<CallRecord, 'id' | 'runId' | 'projectId' | 'stage' | 'agent' | 'createdAt'>) {
  return db.transaction('rw', [db.runs, db.calls], async () => {
    ensureActive(ctx.signal);
    if (ctx.planRevision !== undefined) await activeRun({ id: ctx.runId, planRevision: ctx.planRevision });
    await db.calls.add({ ...record, runId: ctx.runId, projectId: ctx.projectId, stage: ctx.stage, agent: ctx.agent, id: uid('c_'), createdAt: Date.now() });
  });
}

async function agentCall(ctx: CallCtx, messages: ChatMsg[], maxTokens: number, toUi: 'stream' | 'ideation' = 'stream'): Promise<string> {
  ensureActive(ctx.signal);
  if (ctx.planRevision !== undefined) {
    await activeRun({ id: ctx.runId, planRevision: ctx.planRevision });
    ensureActive(ctx.signal);
  }
  const ui = useUI.getState();
  if (toUi === 'stream') ui.streamStart({ runId: ctx.runId, agent: ctx.agent, stage: ctx.stage });
  const append = (d: string) => {
    if (ctx.signal?.aborted) return;
    if (toUi === 'stream') useUI.getState().streamAppend(d);
    else useUI.getState().setIdeation(useUI.getState().ideationText + d, true);
  };
  const started = performance.now();

  if (ctx.replayText !== undefined) {
    const text = ctx.replayText;
    for (let i = 0; i < text.length; i += 220) {
      ensureActive(ctx.signal);
      append(text.slice(i, i + 220));
      await sleep(12);
    }
    ensureActive(ctx.signal);
    await addCall(ctx, {
      model: '录制回放', provider: 'replay', requestId: 'replay', usage: null, usageSource: 'unknown',
      ttftMs: 0, durationMs: Math.round(performance.now() - started), ok: true,
    });
    return text;
  }

  const settings = await getLlmSettings();
  ensureActive(ctx.signal);
  const model = settings.provider === 'custom' ? settings.custom.model : settings.builtinModel;
  await addEvent({ projectId: ctx.projectId, runId: ctx.runId, type: 'call', agent: ctx.agent, text: `${ctx.agent} 调用模型 ${model}（${settings.provider === 'custom' ? '自定义接口' : '平台内置'}）` });
  try {
    ensureActive(ctx.signal);
    const r = await callWithRetry(settings, messages, maxTokens, {
      signal: ctx.signal,
      onDelta: append,
      onReasoning: (d) => toUi === 'stream' && !ctx.signal?.aborted && useUI.getState().reasoningAppend(d),
      onRetry: (n, e) => { addEvent({ projectId: ctx.projectId, runId: ctx.runId, type: 'retry', text: `环境错误（${e.code}）：${e.message}，第 ${n}/2 次退避重试，不消耗修复预算` }); },
    });
    ensureActive(ctx.signal);
    await addCall(ctx, {
      model: r.model, provider: settings.provider,
      upstreamModel: r.upstreamModel ?? null, servedBy: r.provider ?? null,
      requestId: r.requestId, usage: r.usage, usageSource: r.usageSource, ttftMs: r.ttftMs, durationMs: r.durationMs, ok: true,
    });
    await addEvent({
      projectId: ctx.projectId, runId: ctx.runId, type: 'call', agent: ctx.agent,
      text: `${ctx.agent} 调用完成 · request ${r.requestId || '—'} · 提供方 ${providerLabel(r.provider)} · 请求模型 ${r.model} · 实际模型 ${r.upstreamModel || '未返回'} · usage ${r.usage?.total_tokens ?? '未知'} tok · TTFT ${r.ttftMs ?? '—'}ms · ${r.durationMs}ms`,
    });
    ensureActive(ctx.signal);
    return r.content;
  } catch (e) {
    const err = e instanceof LlmError ? e : new LlmError('network', String((e as Error)?.message || e));
    if (e instanceof CancelledError || err.code === 'aborted' || ctx.signal?.aborted) throw new CancelledError('已取消');
    await addCall(ctx, {
      model, provider: settings.provider, requestId: '', usage: null, usageSource: 'unknown', ttftMs: null,
      durationMs: Math.round(performance.now() - started), ok: false, error: `${err.code}: ${err.message}`,
    });
    throw err;
  }
}

/** 结构化输出：zod 校验失败时带错误重试一次 */
async function agentJson<T>(ctx: CallCtx, schema: ZodType<T>, messages: ChatMsg[], maxTokens: number, toUi: 'stream' | 'ideation' = 'stream'): Promise<{ data: T; raw: string }> {
  const raw = await agentCall(ctx, messages, maxTokens, toUi);
  try {
    return { data: parseWith(schema, raw), raw };
  } catch (e) {
    if (ctx.replayText !== undefined) throw e;
    await addEvent({ projectId: ctx.projectId, runId: ctx.runId, type: 'retry', agent: ctx.agent, text: `结构化输出校验失败：${(e as Error).message}，带错误重试 1 次` });
    if (toUi === 'ideation') useUI.getState().setIdeation('', true);
    const raw2 = await agentCall(ctx, [...messages, { role: 'assistant', content: raw }, { role: 'user', content: `你的输出未通过 JSON 校验：${(e as Error).message}。请只输出一个符合要求的合法 JSON 对象。` }], maxTokens, toUi);
    try {
      return { data: parseWith(schema, raw2), raw: raw2 };
    } catch (e2) {
      throw new LlmError('server', `模型两次输出均不符合结构要求：${(e2 as Error).message}`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 版本与工作区辅助                                                    */
/* ------------------------------------------------------------------ */

async function nextVersion(ws: GitWorkspace) {
  const tags = await ws.listTags();
  const nums = tags.map((t) => Number(t.replace(/^v/, ''))).filter((n) => Number.isFinite(n));
  return (nums.length ? Math.max(...nums) : 0) + 1;
}

async function readJson<T>(files: FileMap, path: string): Promise<T | null> {
  try { return files[path] ? (JSON.parse(files[path]) as T) : null; } catch { return null; }
}

export async function deliveredContext(projectId: string) {
  const ws = new GitWorkspace(projectId);
  await ws.init();
  if (!(await ws.hasCommits())) return null;
  const sha = await ws.resolve('main');
  const files = await ws.readTree(sha);
  return {
    files,
    plan: await readJson<PlanSpec>(files, '/.atoms/plan.json'),
    criteria: (await readJson<{ criteria: Criterion[] }>(files, '/.atoms/acceptance.json'))?.criteria || null,
    sha,
  };
}

/* ------------------------------------------------------------------ */
/* 产品构思                                                            */
/* ------------------------------------------------------------------ */

export async function sendIdeation(projectId: string, text: string, fast = false, composer?: { expectedRunId?: string; draftId?: string }) {
  const ui = useUI.getState();
  if (composer) {
    const accepted = await db.transaction('rw', [db.runs, db.messages, db.projects, db.chatDrafts], async () => {
      const latest = await latestRun(projectId);
      if (!canWriteProject(projectId) || useUI.getState().ideating || isWorkspaceBusy()
        || latest?.id !== composer.expectedRunId || (latest && OPEN_RUN.includes(latest.status))) return false;
      await addMessage({ projectId, role: 'user', content: text });
      await clearChatDraft(projectId, composer.draftId);
      return true;
    });
    if (!accepted) return false;
  } else {
    await addMessage({ projectId, role: 'user', content: text });
  }
  ui.setIdeation('', true);
  const ctx: CallCtx = { projectId, runId: `ideation-${projectId}`, stage: 'ideation', agent: '产品' };
  try {
    const project = await db.projects.get(projectId);
    if (!project) return false;
    const delivered = project.currentVersion > 0 ? await deliveredContext(projectId) : null;
    const draft = await db.drafts.get(projectId);
    const history = (await db.messages.where('projectId').equals(projectId).sortBy('createdAt'))
      .filter((m) => !m.supplementStatus && !m.supplementMessageId
        && (m.role === 'user' || (m.role === 'agent' && m.agent === 'product' && m.kind === 'text') || m.kind === 'summary' || m.kind === 'change_request'))
      .slice(-16)
      .map<ChatMsg>((m) => (m.role === 'user' ? { role: 'user', content: m.content } : { role: 'assistant', content: m.raw || m.content }));
    const localRelay = usesLocalRelay(await getLlmSettings());
    let system = productIdeationPrompt(fast || project.mode === 'fast', localRelay);
    if (delivered?.plan) system += `\n\n## 增量版本\n当前已交付 v${project.currentVersion}，方案如下：${JSON.stringify(delivered.plan)}\n用户的新需求在已有代码上增量实现：输出更新后的完整 plan（保留已交付功能，scope 追加新功能并在开头写明本版目标），roadmap 去掉已完成项。`;
    if (draft && draft.status === 'draft') system += `\n\n## 当前方案卡（修订 ${draft.revision}${draft.editedByUser ? '，用户手动编辑过，以此为准' : ''}）\n${JSON.stringify(draft.plan)}`;

    const { data, raw } = await agentJson(ctx, IdeationSchema, [{ role: 'system', content: system }, ...history], 6000, 'ideation');
    await addMessage({ projectId, role: 'agent', agent: 'product', kind: 'text', content: data.reply, options: (data.options || []).filter((o) => o.label).map((o) => ({ label: o.label as string, impact: o.impact })), raw });
    if (data.ready && data.plan) {
      if (localRelay) await addMessage({ projectId, role: 'system', kind: 'text', content: `提示：${LOCAL_RELAY_APP_NOTE}如需真实模型回复，可在方案卡中改选“真实模型”档（需平台内置 AI 可用）。` });
      const kind = project.currentVersion > 0 ? 'incremental' : 'initial';
      const userTexts = (await db.messages.where('projectId').equals(projectId).sortBy('createdAt')).filter((m) => m.role === 'user' && !m.supplementStatus).slice(-3).map((m) => m.content);
      const next: Draft = {
        projectId, revision: (draft?.revision || 0) + 1, plan: data.plan, status: 'draft', kind,
        runGoal: kind === 'incremental' ? userTexts.slice(-1).join('；') : userTexts.join('；'),
        baseVersion: project.currentVersion, editedByUser: false, updatedAt: Date.now(),
      };
      await db.drafts.put(next);
      if (!project.name || project.name === '新项目') await db.projects.update(projectId, { name: data.plan.title });
      await addMessage({ projectId, role: 'agent', agent: 'product', kind: 'plan', content: `方案卡 · 修订 ${next.revision}`, revision: next.revision });
      if (fast || project.mode === 'fast') {
        await addEvent({ projectId, runId: ctx.runId, type: 'info', text: '快速模式：跳过方案确认，自动采用能力清单默认值' });
        await confirmDraft(projectId);
      }
    }
  } catch (e) {
    const msg = e instanceof LlmError ? friendlyLlmError(e) : (e as Error).message;
    await addMessage({ projectId, role: 'system', kind: 'error', content: `产品 Agent 调用失败：${msg}` });
  } finally {
    useUI.getState().setIdeation('', false);
  }
  return true;
}

export function providerLabel(p?: string | null) {
  return p === 'relay' ? '中转站' : p === 'platform' ? '平台网关' : p === 'custom' ? '自定义接口' : '未知';
}

/** 统计/总结中的模型描述：提供方 + 请求模型 + 实际模型 */
export function describeModel(c: { model: string; upstreamModel?: string | null; servedBy?: string | null }) {
  const actual = c.upstreamModel && c.upstreamModel !== c.model ? ` → ${c.upstreamModel}` : '';
  return `${providerLabel(c.servedBy)}：${c.model}${actual}`;
}

export function friendlyLlmError(e: LlmError) {
  switch (e.code) {
    case 'quota': return `额度不足：${e.message}（不计入修复轮次；可稍后点「继续」，或在右上角「模型设置」改用自定义接口）`;
    case 'rate_limit': return `请求过于频繁或免费层限流${e.retryAfter ? `，约 ${e.retryAfter} 秒后可重试` : ''}：${e.message}`;
    case 'auth': return `鉴权失败：${e.message}（内置模型出现此错误属于平台服务端凭证问题，不计入修复轮次，可稍后点「继续」；自定义接口请检查 API Key）`;
    case 'timeout': return `模型响应超时：${e.message}`;
    case 'network': return `网络不可用或接口不允许跨域：${e.message}`;
    default: return e.message;
  }
}

export async function saveDraftEdit(projectId: string, plan: PlanSpec) {
  const d = await db.drafts.get(projectId);
  if (!d || d.status !== 'draft' || d.replay) return;
  const revision = d.revision + 1;
  await db.drafts.put({ ...d, plan, revision, editedByUser: true, updatedAt: Date.now() });
  await addMessage({ projectId, role: 'system', kind: 'text', content: `你编辑了方案卡，已保存为修订 ${revision}。执行时将读取此修订。` });
}

export async function confirmDraft(projectId: string) {
  return withWorkspaceWrite(async () => {
    const d = await db.drafts.get(projectId);
    if (!d || d.status !== 'draft') return;
    const pending = await latestRun(projectId);
    if (pending && OPEN_RUN.includes(pending.status)) {
      await addMessage({ projectId, role: 'system', kind: 'error', content: '请先完成或取消当前运行。' });
      return;
    }
    await db.drafts.put({ ...d, status: 'confirmed', updatedAt: Date.now() });
    await addMessage({ projectId, role: 'system', kind: 'text', content: `已确认方案卡修订 ${d.revision}，开始执行：产品（验收标准）→ 架构师 → 工程师 → 测试 → 交付。` });
    return startRun(projectId, d);
  });
}

/** 从内置示例创建项目（录制回放） */
export async function createExampleProject(exampleId: string, guidedReplay = false) {
  const ex = EXAMPLES.find((e) => e.id === exampleId)!;
  const id = uid('p_');
  await db.projects.add({ id, name: guidedReplay ? `${ex.plan.title} · 途中补充` : ex.plan.title, createdAt: Date.now(), updatedAt: Date.now(),
    currentVersion: 0, mode: 'ideation', example: ex.id, guidedReplay, scopedPreviewStorage: true });
  await addMessage({ projectId: id, role: 'user', content: ex.prompt });
  await addMessage({ projectId: id, role: 'agent', agent: 'product', kind: 'text', content: ex.reply });
  await db.drafts.put({ projectId: id, revision: 1, plan: ex.plan, status: 'draft', kind: 'initial', runGoal: ex.prompt, baseVersion: 0, editedByUser: false, replay: ex.replay, updatedAt: Date.now() });
  await addMessage({ projectId: id, role: 'agent', agent: 'product', kind: 'plan', content: '方案卡 · 修订 1', revision: 1 });
  return id;
}

export async function startExampleFollowUp(projectId: string, replay: string) {
  return withWorkspaceWrite(async () => {
    const ui = useUI.getState();
    if (!ui.writable || ui.ideating || ui.projectId !== projectId) return;
    const project = await db.projects.get(projectId);
    const followUp = EXAMPLES.find((example) => example.id === project?.example)?.followUps?.find((item) => item.replay === replay);
    const draft = await db.drafts.get(projectId);
    if (project?.currentVersion !== 1 || !followUp || draft?.status !== 'confirmed') return;
    const run = await latestRun(projectId);
    if (run && OPEN_RUN.includes(run.status)) return;

    const ws = new GitWorkspace(projectId);
    if (await ws.resolve('main') !== await ws.resolve('v1')) return;
    const revision = draft.revision + 1;
    await addMessage({ projectId, role: 'user', content: followUp.goal });
    await addMessage({ projectId, role: 'agent', agent: 'product', kind: 'text', content: `这次在 v1 上增加筛选。AC-1～AC-3 检查旧功能，AC-5 验证筛选。${followUp.desc}` });
    await db.drafts.put({ projectId, revision, plan: followUp.plan, status: 'draft', kind: 'incremental', runGoal: followUp.goal, baseVersion: 1, editedByUser: false, replay: followUp.replay, updatedAt: Date.now() });
    await addMessage({ projectId, role: 'agent', agent: 'product', kind: 'plan', content: `方案卡 · 修订 ${revision}`, revision });
  });
}

/* ------------------------------------------------------------------ */
/* Run 生命周期                                                        */
/* ------------------------------------------------------------------ */

async function startRun(projectId: string, draft: Draft) {
  const ws = new GitWorkspace(projectId);
  await ws.init();
  const hasMain = await ws.hasCommits();
  const baseSha = hasMain ? await ws.resolve('main') : null;
  const version = await nextVersion(ws);
  const id = 'r' + uid().slice(0, 8);
  const replayPaused = draft.replay === 'todo-v2' && (await db.projects.get(projectId))?.guidedReplay;
  const run: Run = {
    id, projectId, version, kind: hasMain ? 'incremental' : 'initial', baseSha, baseVersion: draft.baseVersion,
    branch: `candidate/v${version}/${id}`, status: 'running', stage: 'acceptance', plan: draft.plan, planRevision: draft.revision,
    goal: draft.runGoal || draft.plan.goal, fixRound: 0, checkpoints: [], replay: draft.replay, replayPaused, startedAt: Date.now(),
  };
  if (baseSha) await ws.setBranch(run.branch, baseSha);
  await db.runs.add(run);
  await addEvent({ projectId, runId: id, type: 'info', agent: '编排器', text: `创建 run ${id}：v${version}，候选分支 ${run.branch}，基于 ${baseSha ? `main@${short(baseSha)}` : '空仓库'}，方案修订 ${draft.revision}` });
  useUI.getState().bumpGit();
  void driveRun(id);
  return id;
}

export async function submitCodeEdit(projectId: string, baseSha: string, edits: FileMap) {
  return submitSnapshotEdit(projectId, baseSha, { source: 'code-edit', edits });
}

export async function submitVisualEdit(projectId: string, tag: PreviewTag, selectionId: string, instruction: string) {
  const goal = instruction.trim();
  if (!goal) throw new Error('请填写希望如何修改选中的元素。');
  return submitSnapshotEdit(projectId, tag.sha, { source: 'visual-edit', sessionId: tag.sessionId, selectionId, goal });
}

type SnapshotEdit =
  | { source: 'code-edit'; edits: FileMap }
  | { source: 'visual-edit'; sessionId: string; selectionId: string; goal: string };

async function submitSnapshotEdit(projectId: string, baseSha: string, edit: SnapshotEdit) {
  const id = await withWorkspaceWrite(async () => {
    const ui = useUI.getState();
    if (ui.projectId !== projectId || !ui.writable || ui.preview?.editableProjectId !== projectId || ui.preview.tag.sha !== baseSha) {
      throw new Error('请在可写标签页打开当前版本后再编辑。');
    }
    if (edit.source === 'visual-edit' && ui.preview.tag.sessionId !== edit.sessionId) {
      throw new Error('预览已切换，请在当前版本重新圈选。');
    }
    const project = await db.projects.get(projectId);
    const pending = await db.runs.where('projectId').equals(projectId)
      .filter((r) => OPEN_RUN.includes(r.status)).first();
    if (pending) throw new Error('请先完成或放弃项目中尚未结束的运行。');

    const context = await deliveredContext(projectId);
    if (!project || !context || context.sha !== baseSha) throw new Error('当前版本已变更，请重新打开后再编辑。');
    const plan = context.plan as (PlanSpec & { revision?: number }) | null;
    const arch = await readJson<ArchSpec>(context.files, '/.atoms/arch.json');
    if (!plan || !arch || !context.criteria) throw new Error('当前版本缺少方案、架构或验收记录。');
    let codeEdits: FileMap | undefined;
    if (edit.source === 'code-edit') {
      const ops: FileOp[] = Object.entries(edit.edits)
        .filter(([path, content]) => context.files[path] !== content)
        .map(([path, content]) => ({ op: 'update', path, content }));
      if (ops.some(({ path }) => !isEditableAppFile(path))) throw new Error('改动包含只读文件。');
      if (!ops.length) throw new Error('请先修改至少一个文件。');
      const errors = validateChangeSet(context.files, ops, applyOps(context.files, ops));
      if (errors.length) throw new Error(errors.join('\n'));
      codeEdits = Object.fromEntries(ops.map(({ path, content }) => [path, content]));
    } else {
      selectionContext(context.files, edit.selectionId);
    }

    const ws = new GitWorkspace(projectId);
    const version = await nextVersion(ws);
    const runId = uid('r');
    const run: Run = {
      id: runId, projectId, version, kind: 'incremental', baseSha, baseVersion: project.currentVersion,
      branch: `candidate/v${version}/${runId}`, status: 'running', stage: 'engineer',
      plan, planRevision: plan.revision ?? 1, arch, criteria: context.criteria.map((criterion) => ({ ...criterion, regression: true })),
      source: edit.source, codeEdits, selectionId: edit.source === 'visual-edit' ? edit.selectionId : undefined,
      goal: edit.source === 'visual-edit' ? edit.goal : '手动修改代码', fixRound: 0, checkpoints: [], startedAt: Date.now(),
    };
    await db.runs.add(run);
    void driveRun(runId);
    return runId;
  });
  if (!id) throw new Error('正在处理另一项运行，请完成后再提交。');
  return id;
}

export async function submitSupplement(projectId: string, expectedRunId: string, messageId: string, text: string) {
  const accepted = await admitSupplement(projectId, expectedRunId, messageId, text);
  if (accepted) await wakeManualSupplement(expectedRunId);
  return accepted;
}

export function continueGuidedReplay(runId: string) {
  return db.transaction('rw', db.runs, async () => {
    const run = await getRun(runId);
    if (!canWriteProject(run.projectId) || run.replay !== 'todo-v2' || !run.replayPaused
      || run.status !== 'running' || run.stage !== 'engineer') return;
    await patchRun(runId, { replayPaused: false });
  });
}

async function waitForGuidedReplay(run: Run, signal: AbortSignal) {
  if (!run.replayPaused || run.replay !== 'todo-v2') return;
  ensureActive(signal);
  let cleanup = () => {};
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new CancelledError());
      signal.addEventListener('abort', abort, { once: true });
      const subscription = liveQuery(() => db.runs.get(run.id)).subscribe({
        next(current) {
          if (current?.status !== 'running') abort();
          else if (!current.replayPaused) resolve();
        },
        error: reject,
      });
      cleanup = () => {
        signal.removeEventListener('abort', abort);
        subscription.unsubscribe();
      };
    });
  } finally {
    cleanup();
  }
}

async function wakeManualSupplement(runId: string) {
  if (isRunActive(runId)) return;
  const run = await getRun(runId);
  if (run.status !== 'awaiting_confirmation' || run.stage !== 'verify' || run.changeRequest) return;
  const started = await db.transaction('rw', [db.runs, db.messages], async () => {
    const current = await getRun(runId);
    if (current.status !== 'awaiting_confirmation' || current.stage !== 'verify' || current.changeRequest
      || hasCurrentVerification(current)) return false;
    await patchRun(runId, { status: 'running' });
    return true;
  });
  if (started) void driveRun(runId);
}

export async function cancelRun(runId: string) {
  const run = await db.transaction('rw', [db.runs, db.messages, db.chatDrafts], async () => {
    const current = await getRun(runId);
    if (!canWriteProject(current.projectId) || !OPEN_RUN.includes(current.status)
      || current.status === 'delivering' || current.status === 'stopping') return;
    await returnSupplements(current.projectId, await pendingSupplements(runId));
    return patchRun(runId, { status: 'stopping', error: undefined, supplementProposal: undefined, changeRequest: null });
  });
  if (!run) return false;
  stopping.add(runId);
  try {
    controllers.get(runId)?.abort();
    if (bridge.expected?.runId === runId) {
      bridge.expect(null);
      bridge.cancelAll();
    }
    if (useUI.getState().stream?.runId === runId) useUI.getState().streamEnd();
    await finalizeStop(run, '用户取消');
  } catch (error) {
    await patchRun(runId, { error: '停止流程暂停：' + (error as Error).message + '。重新打开项目以恢复。' });
  } finally {
    controllers.delete(runId);
    stopping.delete(runId);
    useUI.getState().bumpGit();
  }
  return true;
}

async function finalizeStop(run: Run, reason: string) {
  await candidateWrites.get(run.id)?.catch(() => undefined);
  const ws = new GitWorkspace(run.projectId);
  let failedBranch: string | undefined;
  let headSha = run.headSha;
  const branches = await ws.listBranches();
  const artifact = 'failed/v' + run.version + '/' + run.id;
  if (branches.includes(run.branch)) {
    const head = await ws.resolve(run.branch);
    if (head !== run.baseSha) {
      headSha = head;
      failedBranch = artifact;
      await ws.setBranch(failedBranch, head);
    }
    await ws.deleteBranch(run.branch);
  } else if (branches.includes(artifact)) {
    failedBranch = artifact;
    headSha = await ws.resolve(artifact);
  }
  await ws.flush();
  await restorePreviewToMain(run.projectId);
  if (useUI.getState().projectId === run.projectId) useUI.getState().setRightTab('preview');
  await db.transaction('rw', [db.runs, db.events], async () => {
    await patchRun(run.id, { status: 'cancelled', error: reason, headSha, failedBranch, endedAt: Date.now(), wallMs: Date.now() - run.startedAt });
    await addEvent({ projectId: run.projectId, runId: run.id, type: 'info', text: '运行已取消，已恢复当前版本' });
  });
}

export async function restorePreviewToMain(projectId: string) {
  const ws = new GitWorkspace(projectId);
  if (!(await ws.hasCommits())) {
    if (useUI.getState().projectId === projectId) useUI.getState().clearPreview();
    return;
  }
  const sha = await ws.resolve('main');
  const files = await ws.readTree(sha);
  const tags = (await ws.tagMap())[sha] || [];
  await showMainPreview(projectId, sha, files, tags);
}

async function showMainPreview(projectId: string, sha: string, files: FileMap, tags: string[], onlyWhenIdle = false) {
  const project = await db.projects.get(projectId);
  if (useUI.getState().projectId !== projectId || (onlyWhenIdle && isWorkspaceBusy())) return;
  bridge.expect(null);
  useUI.getState().showPreview({
    tag: { runId: 'view', sha, sessionId: uid('s') }, files,
    label: `main@${short(sha)}${tags.length ? ` (${tags.join(',')})` : ''}`,
    source: 'view', editableProjectId: projectId,
    storageNamespace: project?.scopedPreviewStorage ? projectId : undefined,
  });
}

export async function resumeRun(runId: string) {
  return withWorkspaceWrite(async () => {
    const run = await db.transaction('rw', [db.runs, db.messages], async () => {
      const current = await getRun(runId);
      if (!canWriteProject(current.projectId) || (await latestRun(current.projectId))?.id !== runId
        || ![...EXECUTING, 'interrupted'].includes(current.status)) return;
      for (const m of await pendingSupplements(runId)) {
        if (m.supplementStatus === 'applying') await db.messages.update(m.id, { supplementStatus: 'queued' });
      }
      return patchRun(runId, { status: 'running', error: undefined });
    });
    if (!run) return;
    if (run.source === 'visual-edit' && await new GitWorkspace(run.projectId).resolve('main') !== run.baseSha) {
      await failRun(run, '当前版本已变更，请在当前版本重新圈选');
      return;
    }
    await addEvent({ projectId: run.projectId, runId, type: 'info', text: '从检查点继续：' + (run.checkpoints.at(-1)?.note || '起点') });
    void driveRun(runId);
  });
}

async function driveRun(runId: string) {
  if (isRunActive(runId)) return;
  const ac = new AbortController();
  controllers.set(runId, ac);
  const signal = ac.signal;
  useUI.getState().bumpGit();
  try {
    for (;;) {
      ensureActive(signal);
      let run = await getRun(runId);
      await activeRun(run);
      // A step can finish while a supplement is being saved. Recheck at each boundary.
      if (run.criteria && !run.replayPaused) {
        run = await applySupplements(run, signal);
        if (run.status === 'awaiting_confirmation') return;
      }
      if (!run.criteria) {
        if ((await stageAcceptance(run, signal)).status === 'awaiting_confirmation') return;
        continue;
      }
      if (!run.arch) {
        if ((await stageArchitect(run, signal)).status === 'awaiting_confirmation') return;
        continue;
      }
      if (!run.headSha || (run.generationRevision ?? run.planRevision) !== run.planRevision) {
        if (run.source === 'code-edit') await stageCodeEdit(run, signal);
        else await stageEngineer(run, signal);
        continue;
      }
      if (run.fixInProgress) {
        const ok = await stageFix(run, signal);
        if (!ok) {
          run = await activeRun(run);
          if ((await pendingSupplements(run.id)).length) continue;
          if (run.fixRound >= MAX_FIX_ROUNDS) {
            if (await failRun(run, '修复预算（3 轮）用尽：工程师输出未通过协议校验')) return;
          } else {
            await updateActiveRun(run, { fixRound: run.fixRound + 1 });
          }
        }
        continue;
      }
      if ((run.verifyRetries ?? 0) > MAX_VERIFY_RETRIES) {
        if (await failRun(run, `DOM 断言连续 ${MAX_VERIFY_RETRIES + 1} 次未能在 120 秒内回传结果（预览 iframe 无响应），请检查生成应用是否有死循环或无限渲染`)) return;
        continue;
      }
      const result = await stageVerify(run, signal);
      run = await activeRun(run);
      if (result.result === 'stale') continue;
      if (result.result === 'retry') {
        const tries = run.verifyRetries ?? 0;
        if (tries <= MAX_VERIFY_RETRIES) {
          await addRunEvent(run, { type: 'retry', agent: '测试', text: `重新加载预览重试验收（第 ${tries}/${MAX_VERIFY_RETRIES} 次），不消耗修复预算` });
        }
        continue;
      }
      if (result.result === 'pass') {
        if (await deliver(run)) return;
        continue;
      }
      if (result.result === 'manual') {
        const waiting = await db.transaction('rw', [db.runs, db.messages, db.projects], async () => {
          const current = await activeRun(run);
          if (!hasCurrentVerification(current) || (await pendingSupplements(runId)).length) return false;
          await patchRun(runId, { status: 'awaiting_confirmation', stage: 'verify' });
          await addMessage({ projectId: run.projectId, role: 'agent', agent: 'tester', kind: 'text', runId, content: '自动检查全部通过，还有必须人工确认的验收项。请在「验收」面板逐条确认后交付。' });
          return true;
        });
        if (waiting) return;
        continue;
      }
      if ((await pendingSupplements(run.id)).length) continue;
      const exhausted = run.fixRound >= MAX_FIX_ROUNDS;
      if (run.source || exhausted) {
        const reason = run.source === 'code-edit' ? '手动修改未通过验收，可继续编辑后重新提交'
          : run.source === 'visual-edit' ? '圈选修改未通过验收，可重新圈选后再试'
            : '修复预算（' + MAX_FIX_ROUNDS + ' 轮）用尽，验收仍未通过';
        if (await failRun(run, reason)) return;
        continue;
      }
      const round = run.fixRound + 1;
      await updateActiveRun(run, { status: 'needs_fix', stage: 'fix', fixInProgress: true, fixRound: round, lastEvidence: result.evidence });
      await addRunEvent(run, { type: 'fix', agent: '测试', text: '验收未通过，交回工程师，进入第 ' + round + '/' + MAX_FIX_ROUNDS + ' 轮修复' });
    }
  } catch (e) {
    if (e instanceof CancelledError || signal.aborted) return;
    await db.transaction('rw', [db.runs, db.events, db.messages, db.projects], async () => {
      const run = await getRun(runId);
      if (!EXECUTING.includes(run.status) && run.status !== 'delivering') return;
      const msg = e instanceof LlmError ? friendlyLlmError(e) : (e as Error).message;
      await patchRun(runId, { ...(run.status === 'delivering' ? {} : { status: 'interrupted' as const }), error: msg });
      for (const m of await pendingSupplements(runId)) {
        if (m.supplementStatus === 'applying') await db.messages.update(m.id, { supplementStatus: 'queued' });
      }
      await addEvent({ projectId: run.projectId, runId, type: 'error', text: '运行暂停：' + msg });
      await addMessage({ projectId: run.projectId, role: 'system', kind: 'error', runId, content: '运行暂停：' + msg + (run.status === 'delivering' ? '。重新打开项目以恢复交付。' : '。可从检查点继续。') });
    });
  } finally {
    if (controllers.get(runId) === ac) {
      controllers.delete(runId);
      useUI.getState().bumpGit();
      if (!signal.aborted) await wakeManualSupplement(runId);
    }
  }
}

function appendCriteria(existing: Criterion[], additions: Criterion[]) {
  const used = new Set(['BUILD', 'RUNTIME', ...existing.map((c) => c.id)]);
  return [...existing, ...additions.map((c) => {
    let id = c.id;
    if (!id || used.has(id)) {
      let n = 1;
      while (used.has('AC-' + n)) n++;
      id = 'AC-' + n;
    }
    used.add(id);
    return { ...c, id, regression: false };
  })];
}

/** runner 的硬上限：wait 单步 ≤5s；单条标准累计 wait 超过 20s 时整轮断言很可能超时 */
const STEP_WAIT_MAX_MS = 5000;
const MAX_TOTAL_WAIT_MS = 20000;

/**
 * 验收标准可执行性预检。
 * 标准由模型生成，可能写出 runner 不可能满足的断言（例如「输入 1 分钟后等待完成提示」需要真实等 60 秒）。
 * 这类标准在工程师开工前就注定失败，会白白消耗 3 轮修复预算，因此在这里降级为人工项。
 * 返回调整后的标准，以及给用户看的调整说明。
 */
export function preflightCriteria(criteria: Criterion[]): { criteria: Criterion[]; notes: string[] } {
  const notes: string[] = [];
  const out = criteria.map((c) => {
    if (c.method !== 'auto_dom' || !c.steps.length) return c;
    // 单步 wait 超过 runner 上限时会被静默截断，依赖它的断言等于没等，必须降级
    const longWait = c.steps.find((s: any) => s.action === 'wait' && (s.ms || 0) > STEP_WAIT_MAX_MS) as { ms: number } | undefined;
    const totalWait = c.steps.reduce((n, s: any) => n + (s.action === 'wait' ? (s.ms || 300) : 0), 0);
    const waitTooLong = totalWait > MAX_TOTAL_WAIT_MS;
    if (!longWait && !waitTooLong) return c;
    const why = longWait
      ? `需要单步等待 ${longWait.ms} 毫秒，超过 runner 单步上限 ${STEP_WAIT_MAX_MS / 1000} 秒`
      : `累计等待 ${Math.round(totalWait / 1000)} 秒，超过 ${MAX_TOTAL_WAIT_MS / 1000} 秒上限`;
    notes.push(`${c.id}「${c.title}」：${why}，已改为人工验收`);
    return {
      ...c,
      method: 'manual' as const,
      required: false,
      manualHow: `自动断言不可执行（${why}）。请在预览中人工确认：${c.title}。`,
      steps: [],
    };
  });
  return { criteria: out, notes };
}

const supplementSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('apply'),
    additions: z.array(CriterionSchema),
    replacements: z.array(RuleReplacementSchema).default([]),
  }),
  z.object({ decision: z.literal('confirm_scope'), reason: z.string().min(1), impact: z.string().min(1) }),
]).refine((r) => r.decision !== 'apply' || r.additions.length + r.replacements.length > 0, '补充需要对应的验收规则');
const KEEP_PLAN = '继续原方案，补充退回草稿';
const ADJUST_PLAN = '结束本次，补充退回草稿';
const APPROVE_RULE = '确认修改验收规则';

function reviseCriteria(old: Criterion[], replacements: z.infer<typeof RuleReplacementSchema>[]) {
  const changes = new Map(replacements.map((r) => [r.criterion.id, r]));
  if (changes.size !== replacements.length || [...changes.keys()].some((id) => !old.some((c) => c.id === id))) {
    throw new Error('变更引用的旧验收规则无效，请从检查点重试');
  }
  const impact: string[] = [];
  let changesDeliveredRule = false;
  const criteria = old.map((c) => {
    const change = changes.get(c.id);
    if (!change) return c;
    if (c.regression) changesDeliveredRule = true;
    impact.push(c.id + '「' + c.title + '」→「' + change.criterion.title + '」 · ' + change.impact);
    return { ...change.criterion, regression: c.regression };
  });
  return { criteria, impact: impact.join('\n'), changesDeliveredRule };
}

async function applySupplements(run: Run, signal: AbortSignal) {
  for (;;) {
    const message = await db.transaction('rw', [db.runs, db.messages], async () => {
      await activeRun(run);
      const [next] = await pendingSupplements(run.id);
      if (!next) return;
      await db.messages.update(next.id, { supplementStatus: 'applying' });
      return next;
    });
    if (!message) return run;
    const replay = run.replay ? JSON.stringify(
      ['todo-v2', 'todo-v2-fault'].includes(run.replay) && TODO_DEFAULT_ACTIVE.matches(message.content)
        ? { decision: 'apply', additions: [TODO_DEFAULT_ACTIVE.criterion] }
        : { decision: 'confirm_scope', reason: '本次录制回放仅支持筛选版的「默认显示未完成」补充。', impact: '这条补充可保留为草稿，之后由你发送。' },
    ) : undefined;
    const { data } = await agentJson(
      { projectId: run.projectId, runId: run.id, stage: 'supplement', agent: '产品', signal, replayText: replay, planRevision: run.planRevision },
      supplementSchema,
      [{ role: 'system', content: `你审核同一个任务内的用户补充。能力清单：${CAPABILITIES_JSON}
只输出 JSON。普通补充输出 {"decision":"apply","additions":[新 Criterion],"replacements":[]}。沿用已有方案、架构和规则。
只替换受这次补充影响的规则。将旧 ID、完整替代规则和行为变化写到 replacements=[{"criterion":Criterion,"impact":"行为如何变"}]。本次未交付的规则可以随补充修订，已交付的回归规则（regression=true）只有在用户明确要求改变其行为时才列出，由用户另行确认。
涉及能力边界、成本、凭证、外部账号或需要用户决定的范围调整，输出 {"decision":"confirm_scope","reason":"...","impact":"..."}。
验收 DSL 与旧规则一致。用稳定的 data-testid 和独立前置步骤，不借助其他用例状态。新增规则应直接验证用户补充。` },
      { role: 'user', content: JSON.stringify({ plan: run.plan, architecture: run.arch, criteria: run.criteria, supplement: message.content }) }],
      4500,
    );
    run = await db.transaction('rw', [db.runs, db.messages, db.projects, db.events], async () => {
      const current = await activeRun(run);
      const old = current.criteria!;
      if (data.decision === 'confirm_scope') {
        return requestSupplementConfirmation(current, [message.id], old, data.reason, data.impact, [KEEP_PLAN, ADJUST_PLAN]);
      }
      const revised = reviseCriteria(old, data.replacements);
      const generated = appendCriteria(revised.criteria, data.additions);
      const preflight = preflightCriteria(generated);
      const criteria = preflight.criteria;
      if (preflight.notes.length) {
        await addRunEvent(run, { type: 'retry', agent: '产品', text: `验收标准预检：${preflight.notes.join('；')}` });
      }
      const criterionIds = [...data.replacements.map(({ criterion }) => criterion.id), ...criteria.slice(old.length).map((c) => c.id)];
      if (revised.changesDeliveredRule) {
        return requestSupplementConfirmation(current, [message.id], criteria, '补充会改变已交付版本的验收行为，需要你确认。', revised.impact, [APPROVE_RULE, KEEP_PLAN], criterionIds);
      }
      return applySupplementRevision(current, [message], criteria, criterionIds);
    });
    if (run.status === 'awaiting_confirmation') return run;
  }
}

async function requestSupplementConfirmation(run: Run, messageIds: string[], criteria: Criterion[], reason: string, impact: string, options: string[], criterionIds?: string[]) {
  const revision = run.planRevision;
  const message = await addMessage({
    projectId: run.projectId, role: 'agent', agent: 'product', kind: 'change_request', runId: run.id, revision,
    supplementMessageId: messageIds[0],
    content: '方案变更请求 · ' + reason + '\n影响 · ' + impact, options: options.map((label) => ({ label })),
  });
  return patchRun(run.id, {
    status: 'awaiting_confirmation', changeRequest: { reason, impact, options },
    supplementProposal: { criteria, messageIds, criterionIds }, changeRequestMessageId: message.id,
  });
}

async function applySupplementRevision(run: Run, messages: ChatMessage[], criteria: Criterion[], criterionIds?: string[]) {
  const revision = run.planRevision + 1;
  for (const m of messages) await db.messages.update(m.id, { supplementStatus: 'applied', revision, supplementCriterionIds: criterionIds });
  const requirements = messages.map((m) => m.content);
  const note = '补充已纳入需求修订 ' + revision;
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'stage', text: note });
  return patchRun(run.id, {
    status: 'running', planRevision: revision, criteria,
    plan: { ...run.plan, scope: [...run.plan.scope, ...requirements] },
    goal: [run.goal, ...requirements.map((text) => '补充要求：' + text)].join('\n'),
    stage: run.arch ? 'engineer' : 'architect',
    generationRevision: run.generationRevision ?? (run.headSha ? run.planRevision : undefined),
    lastVerifiedSha: undefined, lastVerifiedRevision: undefined, lastEvidence: undefined, verifyRetries: undefined,
    fixInProgress: false, fixRound: 0, changeRequest: null, changeRequestMessageId: undefined, supplementProposal: undefined,
    checkpoints: [...run.checkpoints, { stage: 'acceptance', at: Date.now(), note }],
  });
}

async function stageAcceptance(run: Run, signal: AbortSignal) {
  run = await updateActiveRun(run, { stage: 'acceptance' });
  const base = run.baseSha ? await new GitWorkspace(run.projectId).readTree(run.baseSha) : null;
  const prior = base ? (await readJson<{ criteria: Criterion[] }>(base, '/.atoms/acceptance.json'))?.criteria : null;
  if (base && !prior) throw new Error('基线快照缺少验收规则，无法执行回归验收');
  const replay = replayFor(run)?.acceptance;
  const { data } = await agentJson(
    { projectId: run.projectId, runId: run.id, stage: 'acceptance', agent: '产品', signal, replayText: replay, planRevision: run.planRevision },
    AcceptanceSchema,
    [{ role: 'system', content: '你只输出 JSON。' }, { role: 'user', content: acceptancePrompt(run.plan, prior ?? null, run.goal) }],
    6000,
  );
  const inherited = prior?.map((c) => ({ ...c, regression: true })) ?? [];
  const revised = reviseCriteria(inherited, data.replacements);
  const generated = appendCriteria(revised.criteria, data.criteria.filter((c) => !inherited.some((old) => old.id === c.id)));
  if (generated.length === inherited.length && !revised.impact) throw new Error('模型没有生成本次需求对应的验收规则');
  const { criteria, notes } = preflightCriteria(generated);
  for (const note of notes) {
    await addRunEvent(run, { type: 'retry', agent: '产品', text: `验收标准预检：${note}` });
  }
  if (revised.impact) {
    return db.transaction('rw', [db.runs, db.messages, db.projects], async () => {
      await activeRun(run);
      return requestSupplementConfirmation(run, [], criteria, '本次需求会改变已交付行为，需要你确认。', revised.impact, [APPROVE_RULE, '结束本次']);
    });
  }
  return checkpoint(run, 'acceptance', '验收标准已生成', { criteria }, {
    agent: 'product', kind: 'text',
    content: `本次验收共 ${criteria.length} 条，其中 ${inherited.length} 条直接继承自已交付版本。` +
      (notes.length ? `\n另有 ${notes.length} 条标准超出自动断言的时间上限，已改为可选人工验收：${notes.join('；')}` : ''),
  });
}

async function stageArchitect(run: Run, signal: AbortSignal) {
  run = await updateActiveRun(run, { stage: 'architect' });
  const parent = run.headSha ?? run.baseSha;
  const base = parent ? await new GitWorkspace(run.projectId).readTree(parent) : null;
  const replay = replayFor(run)?.architect;
  const { data } = await agentJson(
    { projectId: run.projectId, runId: run.id, stage: 'architect', agent: '架构师', signal, replayText: replay, planRevision: run.planRevision },
    ArchSchema,
    [{ role: 'system', content: '你只输出 JSON。' }, { role: 'user', content: architectPrompt(run.plan, run.criteria!, base, run.goal) }],
    5000,
  );
  if (!data.feasible) {
    const cr = {
      reason: data.changeRequest?.reason || '架构师判断当前平台无法兑现方案',
      impact: data.changeRequest?.impact || '需调整首版范围',
      options: data.changeRequest?.options?.length ? data.changeRequest.options : ['调整方案'],
    };
    return checkpoint(run, 'architect', '架构师提出方案变更请求，等待用户确认', { status: 'awaiting_confirmation', changeRequest: cr }, {
      agent: 'architect', kind: 'change_request', content: `方案变更请求：${cr.reason}\n影响：${cr.impact}`, options: cr.options.map((o) => ({ label: o })),
    });
  }
  return checkpoint(run, 'architect', '架构设计完成', { arch: data }, {
    agent: 'architect', kind: 'text', content: `架构确定：${data.files.length} 个文件，依赖 ${data.dependencies.join('、') || 'react'}；存储：${data.storage || '内存'}。`,
  });
}

export async function resolveChangeRequest(runId: string, option: string, expectedMessageId: string) {
  const decision = await db.transaction('rw', [db.runs, db.messages, db.chatDrafts, db.events], async () => {
    const run = await getRun(runId);
    if (!canWriteProject(run.projectId) || run.status !== 'awaiting_confirmation'
      || (run.changeRequestMessageId && run.changeRequestMessageId !== expectedMessageId)
      || !run.changeRequest?.options.includes(option)) return;
    const proposal = run.supplementProposal;
    if (!proposal || (option !== APPROVE_RULE && option !== KEEP_PLAN)) return { run, resume: false };
    const messages = (await pendingSupplements(runId)).filter((m) => proposal.messageIds.includes(m.id));
    if (option === APPROVE_RULE) await applySupplementRevision(run, messages, proposal.criteria, proposal.criterionIds);
    else {
      await returnSupplements(run.projectId, messages);
      await patchRun(runId, { status: 'running', changeRequest: null, changeRequestMessageId: undefined, supplementProposal: undefined });
    }
    return { run, resume: true };
  });
  if (!decision) return;
  if (decision.resume) {
    void driveRun(runId);
    return;
  }
  if (!await cancelRun(runId) || decision.run.supplementProposal) return;
  const { projectId, changeRequest } = decision.run;
  const draft = await db.drafts.get(projectId);
  if (draft) await db.drafts.put({ ...draft, status: 'draft' });
  await sendIdeation(projectId, `架构师反馈无法按原方案交付：${changeRequest?.reason}。我选择：${option}。请据此更新方案卡。`);
}

function metaFiles(run: Run, arch: ArchSpec): FileMap {
  return {
    '/.atoms/plan.json': JSON.stringify({ revision: run.planRevision, ...run.plan }, null, 2),
    '/.atoms/acceptance.json': JSON.stringify({ criteria: run.criteria }, null, 2),
    '/.atoms/arch.json': JSON.stringify(arch, null, 2),
  };
}

async function stageCodeEdit(run: Run, signal: AbortSignal) {
  const ws = new GitWorkspace(run.projectId);
  const base = await ws.readTree(run.baseSha!);
  const files = { ...base, ...run.codeEdits, ...metaFiles(run, run.arch!) };
  ensureActive(signal);
  const sha = await commitCandidate(run, run.baseSha, files, `feat(v${run.version}): 手动修改代码 [run:${run.id}]`);
  return checkpoint(run, 'engineer', `手动修改已提交 ${short(sha)}`, { headSha: sha, candidateSha: sha, generationRevision: run.planRevision, codeEdits: undefined, stage: 'verify' });
}

/** 解析 + 校验 + 一次协议重试；返回完整的下一版文件快照 */
async function produceChangeSet(run: Run, base: FileMap, messages: ChatMsg[], stage: 'engineer' | 'fix', signal: AbortSignal,
  { replayText, allowedUpdates }: { replayText?: string; allowedUpdates?: FileMap } = {},
) {
  const ctx: CallCtx = { projectId: run.projectId, runId: run.id, stage, agent: '工程师', signal, replayText, planRevision: run.planRevision };
  let text = await agentCall(ctx, messages, 16000);
  for (let attempt = 0; ; attempt++) {
    const parsed = parseChangeSet(text);
    const next = applyOps(base, parsed.ops);
    const errors = validateChangeSet(base, parsed.ops, next);
    if (allowedUpdates) {
      for (const op of parsed.ops) {
        if (op.op !== 'update' || !Object.prototype.hasOwnProperty.call(allowedUpdates, op.path)) errors.push(`圈选修改不能进行 ${op.op} ${op.path}`);
      }
      if (!Object.keys(allowedUpdates).some((path) => next[path]?.trimEnd() !== base[path].trimEnd())) {
        errors.push('圈选修改没有实际变更');
      }
    }
    if (parsed.openBlock) errors.push(`文件块未闭合：${parsed.openBlock}（输出可能被截断）`);
    if (!errors.length) return { parsed, next };
    await addRunEvent(run, { type: 'retry', agent: '工程师', text: `ChangeSet 校验失败（${errors.length} 项），整体不写入：${errors.slice(0, 3).join('；')}` });
    if (attempt >= 1 || replayText !== undefined) throw new ProtocolError(errors);
    text = await agentCall(ctx, [...messages, { role: 'assistant', content: text }, { role: 'user', content: protocolRetry(errors) }], 16000);
  }
}

async function stageEngineer(run: Run, signal: AbortSignal) {
  run = await updateActiveRun(run, { stage: 'engineer' });
  const ws = new GitWorkspace(run.projectId);
  const parent = run.headSha ?? run.baseSha;
  const snapshot = parent ? await ws.readTree(parent) : {};
  const selection = run.source === 'visual-edit' ? selectionContext(snapshot, run.selectionId ?? '') : null;
  const base: FileMap = selection ? snapshot : { ...snapshot, '/src/lib/atomsAi.ts': ATOMS_AI_FILE };
  const task = selection
    ? visualEditTask(run.goal, selection, run.criteria!)
    : engineerTask(run.plan, run.criteria!, run.arch!, parent ? base : null, run.goal);
  const replay = run.replay && usesDefaultActive(run)
    ? TODO_DEFAULT_ACTIVE.engineer(run.replay, !!snapshot['/src/lib/filter.ts'])
    : replayFor(run)?.engineer;
  let result;
  try {
    result = await produceChangeSet(run, base, [
      { role: 'system', content: engineerPrompt() },
      { role: 'user', content: task },
    ], 'engineer', signal, { replayText: replay, allowedUpdates: selection?.sources });
  } catch (e) {
    if (e instanceof ProtocolError) throw new LlmError('server', `工程师输出两次未通过协议校验：${e.errors.slice(0, 3).join('；')}`);
    throw e;
  }
  await waitForGuidedReplay(run, signal);
  ensureActive(signal);
  const files = { ...result.next, ...metaFiles(run, run.arch!) };
  const msg = `feat(v${run.version}): ${result.parsed.summary || '生成应用'} [run:${run.id}]`;
  const sha = await commitCandidate(run, parent, files, msg);
  const updated = await checkpoint(run, 'engineer', `代码已提交 ${short(sha)}`,
    { headSha: sha, candidateSha: sha, generationRevision: run.planRevision, stage: 'verify' },
    { agent: 'engineer', kind: 'text', content: `${result.parsed.summary || '代码已生成'}（${result.parsed.ops.length} 个文件变更，commit ${short(sha)}）` });
  useUI.getState().bumpGit();
  return updated;
}

function usesDefaultActive(run: Run) {
  return (run.replay === 'todo-v2' || run.replay === 'todo-v2-fault')
    && run.criteria?.some((c) => c.title === TODO_DEFAULT_ACTIVE.criterion.title);
}

function replayFor(run: Run) {
  if (!run.replay) return;
  const replay = REPLAYS[run.replay];
  if (!replay) throw new Error('此运行的录制回放已不可用');
  return replay;
}

function visualEditTask(goal: string, { site, sources }: ReturnType<typeof selectionContext>, criteria: Criterion[]) {
  const files = Object.entries(sources).map(([path, content]) => `<existing path="${path}">\n${content}\n</existing>`).join('\n');
  return [
    `圈选修改要求：${goal}`,
    `定位：${site.path} 第 ${site.line} 行第 ${site.column} 列的 <${site.tag}>。`,
    '仅做与圈选目标相关的最小变更。循环或共用组件内的选区可能对应多个渲染实例，按用户要求处理。',
    '只可对下面提供的文件输出 op="update" 和完整文件内容。保持无关行为、现有数据和用于回归的定位属性，不添加预览标记。',
    `旧版回归标准：${JSON.stringify(criteria)}`,
    files,
  ].join('\n\n');
}

async function stageFix(run: Run, signal: AbortSignal): Promise<boolean> {
  run = await updateActiveRun(run, { stage: 'fix', status: 'running' });
  const ws = new GitWorkspace(run.projectId);
  const base = await ws.readTree(run.headSha!);
  const replayList = replayFor(run)?.fixes;
  const fix = replayList ? replayList[Math.min(run.fixRound - 1, replayList.length - 1)] : undefined;
  const replay = usesDefaultActive(run) ? TODO_DEFAULT_ACTIVE.fix(fix) : fix;
  try {
    if (run.replay && replay === undefined) throw new ProtocolError(['录制回放没有本轮修复输出']);
    const result = await produceChangeSet(run, base, [
      { role: 'system', content: engineerPrompt() },
      { role: 'user', content: fixTask(run.fixRound, run.lastEvidence || '', base, run.criteria!) },
    ], 'fix', signal, { replayText: replay });
    ensureActive(signal);
    const msg = `fix(v${run.version}): ${result.parsed.summary || '修复验收问题'}（第 ${run.fixRound}/${MAX_FIX_ROUNDS} 轮）[run:${run.id}]`;
    const sha = await commitCandidate(run, run.headSha!, { ...result.next, ...metaFiles(run, run.arch!) }, msg);
    await checkpoint(run, 'fix', `第 ${run.fixRound} 轮修复已提交 ${short(sha)}`,
      { headSha: sha, candidateSha: sha, generationRevision: run.planRevision, fixInProgress: false, stage: 'verify' },
      { agent: 'engineer', kind: 'text', content: `第 ${run.fixRound} 轮修复：${result.parsed.summary || '已修复'}（commit ${short(sha)}），重跑全部检查。` });
    useUI.getState().bumpGit();
    return true;
  } catch (e) {
    if (e instanceof ProtocolError) {
      await updateActiveRun(run, { lastEvidence: `上一轮修复输出未通过协议校验：\n${e.errors.join('\n')}\n\n原始验收证据：\n${run.lastEvidence}` });
      return false;
    }
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* 验收                                                                */
/* ------------------------------------------------------------------ */

interface VerifyOutcome { result: 'pass' | 'fail' | 'manual' | 'stale' | 'retry'; evidence: string }

export function matchesVerification(run: Run, record: AcceptanceRecord) {
  return record.commitSha === run.headSha && record.planRevision === run.planRevision
    && (record.verificationEpoch ?? 0) === (run.verificationEpoch ?? 0);
}

function hasCurrentVerification(run: Run) {
  return !!run.headSha && (run.candidateSha ?? run.headSha) === run.headSha
    && run.lastVerifiedSha === run.headSha && run.lastVerifiedRevision === run.planRevision;
}

async function stageVerify(run: Run, signal: AbortSignal): Promise<VerifyOutcome> {
  const ws = new GitWorkspace(run.projectId);
  const sha = run.headSha!;
  const files = await ws.readTree(sha);
  const criteria = run.criteria || [];
  const recs: AcceptanceRecord[] = [];
  const rec = (r: Omit<AcceptanceRecord, 'id' | 'runId' | 'projectId' | 'commitSha' | 'round' | 'at'>) =>
    recs.push({ ...r, id: uid('a_'), runId: run.id, projectId: run.projectId, commitSha: sha,
      planRevision: run.planRevision, verificationEpoch: run.verificationEpoch, round: run.fixRound, at: Date.now() });

  let tag: PreviewTag | null = null;
  let build = null as Awaited<ReturnType<typeof bridge.wait>>;
  for (let attempt = 0; attempt < 3 && !build; attempt++) {
    ensureActive(signal);
    if (attempt > 0) await addRunEvent(run, { type: 'retry', text: `预览打包超时（bundler/CDN），第 ${attempt}/2 次重新加载，不消耗修复预算` });
    tag = { runId: run.id, sha, sessionId: uid('s') };
    await updateActiveRun(run, { status: 'awaiting_preview', stage: 'verify', previewSessionId: tag.sessionId });
    ensureActive(signal);
    bridge.expect(tag);
    useUI.getState().showPreview({ tag, files, label: `${run.branch} @ ${short(sha)}`, source: 'run' });
    useUI.getState().setRightTab('preview');
    await addRunEvent(run, { type: 'verify', agent: '测试', text: `加载预览会话 ${tag.sessionId}（commit ${short(sha)}），等待构建事件` });
    ensureActive(signal);
    build = await bridge.wait((e) => e.kind === 'build_ok' || e.kind === 'build_error', 150000);
  }
  ensureActive(signal);
  if (!build || !tag) throw new LlmError('network', '预览打包服务连续 3 次超时（可能是 Sandpack 公共 bundler 或 npm CDN 不可用）');

  const autoCriteria = criteria.filter((c) => c.method === 'auto_dom');
  const manualCriteria = criteria.filter((c) => c.method === 'manual');
  const skip = (why: string) => autoCriteria.forEach((c) => rec({ criterionId: c.id, title: c.title, method: 'auto_dom', required: c.required, regression: c.regression, action: `${c.steps.length} 步 DSL`, observed: why, verdict: 'unverified' }));

  if (build.kind === 'build_error') {
    rec({ criterionId: 'BUILD', title: '构建成功', method: 'build', required: true, regression: false, action: '等待 Sandpack done 事件', observed: String(build.data?.message || '编译错误').slice(0, 1200), verdict: 'fail' });
    rec({ criterionId: 'RUNTIME', title: '页面可运行', method: 'runtime', required: true, regression: false, action: '挂载后 5 秒观察', observed: '构建失败，未执行', verdict: 'unverified' });
    skip('构建失败，未执行');
  } else {
    rec({ criterionId: 'BUILD', title: '构建成功', method: 'build', required: true, regression: false, action: '等待 Sandpack done 事件', observed: 'bundler 报告 done，无编译错误', verdict: 'pass' });
    const rt = await bridge.wait((e) => e.kind === 'runtime', 25000);
    ensureActive(signal);
    const errs: string[] = rt?.data?.errors || [];
    const runtimeOk = !!rt && errs.length === 0 && rt.data.rootNonEmpty;
    rec({
      criterionId: 'RUNTIME', title: '页面可运行', method: 'runtime', required: true, regression: false, action: '挂载后 5 秒内采集未捕获异常 / console.error，检查 #root 非空',
      observed: !rt ? '25 秒内未收到 runner 回传（入口可能在模块加载时抛错）' : runtimeOk ? `无异常，#root 渲染：「${rt.data.textSample.slice(0, 60)}」` : errs.length ? errs.join('\n').slice(0, 1200) : '#root 为空',
      verdict: runtimeOk ? 'pass' : 'fail',
    });
    if (!runtimeOk) skip('页面不可运行，未执行');
    else if (autoCriteria.length) {
      await addRunEvent(run, { type: 'verify', agent: '测试', text: `执行 ${autoCriteria.length} 条 DOM 断言` });
      ensureActive(signal);
      const results = await bridge.runTests(tag, autoCriteria.map((c) => ({ criterionId: c.id, steps: c.steps as any })), 120000);
      ensureActive(signal);
      if (!results) {
        await addRunEvent(run, { type: 'verify', agent: '测试', text: 'DOM 断言在 120 秒内没有回传结果（预览 iframe 可能卡死）。本轮按未验证处理。' });
      }
      for (const c of autoCriteria) {
        const r = results?.find((x) => x.criterionId === c.id);
        const reloadNote = c.steps.some((s: any) => s.action === 'reload') ? RELOAD_LIMITATION : '';
        // 整轮超时（results 为 null）时不把标准判为失败，否则会触发无意义的修复轮次；
        // 记为 unverified 让编排器按环境问题重试预览。
        const observed = r ? r.observed : results ? '断言没有回传该条结果' : '断言整轮超时，未执行';
        const verdict = r ? (r.pass ? 'pass' : 'fail') : results ? 'fail' : 'unverified';
        rec({ criterionId: c.id, title: c.title, method: 'auto_dom', required: c.required, regression: c.regression, action: c.steps.map((s: any) => `${s.action}${s.target ? ' ' + s.target : ''}${s.value ? `="${s.value}"` : ''}${s.text ? ` "${s.text}"` : ''}${s.count != null ? ` =${s.count}` : ''}`).join(' → '), observed: observed + reloadNote, verdict });
      }
    }
  }
  const prevManual = latestRecords(await db.records.where('runId').equals(run.id)
    .filter((r) => r.method === 'manual' && matchesVerification(run, r)).toArray());
  for (const c of manualCriteria) {
    const p = prevManual.find((m) => m.criterionId === c.id && m.verdict !== 'unverified');
    rec({ criterionId: c.id, title: c.title, method: 'manual', required: c.required, regression: c.regression, action: c.manualHow || '人工检查', observed: p ? p.observed : '等待人工确认', verdict: p ? p.verdict : 'unverified' });
  }
  const failed = recs.filter((r) => r.verdict === 'fail');
  const unverifiedAuto = recs.some((r) => r.method !== 'manual' && r.verdict === 'unverified');
  // Count a timeout in the same transaction as its records so a resume keeps the retry limit.
  const retryPreview = failed.length === 0 && unverifiedAuto;
  const recorded = await db.transaction('rw', [db.runs, db.records, db.messages], async () => {
    const current = await activeRun(run);
    if (current.headSha !== sha || current.verificationEpoch !== run.verificationEpoch || (await pendingSupplements(run.id)).length) return false;
    await db.records.bulkAdd(recs);
    await patchRun(run.id, {
      lastVerifiedSha: retryPreview ? undefined : sha,
      lastVerifiedRevision: retryPreview ? undefined : run.planRevision,
      verifyRetries: retryPreview ? (current.verifyRetries ?? 0) + 1 : undefined,
    });
    return true;
  });
  if (!recorded) return { result: 'stale', evidence: '' };

  const passCount = recs.filter((r) => r.verdict === 'pass').length;
  await addRunEvent(run, { type: 'verify', agent: '测试', text: `验收 ${short(sha)}：通过 ${passCount}，失败 ${failed.length}，未验证 ${recs.length - passCount - failed.length}` });
  // 断言整轮超时（iframe 卡死）属于环境问题：不判失败、不消耗修复预算，交给编排器重载预览重试。
  if (retryPreview) {
    return { result: 'retry', evidence: '' };
  }
  if (failed.length) {
    const evidence = failed.map((r) => `[${r.criterionId}] ${r.title}（${r.method}）\n动作：${r.action}\n观察：${r.observed}`).join('\n\n');
    return { result: 'fail', evidence };
  }
  const blockingManual = recs.filter((r) => r.method === 'manual' && r.required && r.verdict !== 'pass');
  return { result: blockingManual.length ? 'manual' : 'pass', evidence: '' };
}

export async function confirmManual(runId: string, recordId: string, pass: boolean, note: string) {
  return withWorkspaceWrite(async () => {
    const confirmed = await db.transaction('rw', [db.runs, db.messages, db.records, db.events], async () => {
      const run = await getRun(runId);
      if (!canWriteProject(run.projectId) || run.status !== 'awaiting_confirmation' || run.stage !== 'verify'
        || run.changeRequest || !hasCurrentVerification(run) || (await pendingSupplements(runId)).length) return;
      const clicked = await db.records.get(recordId);
      if (!clicked || clicked.runId !== runId || clicked.method !== 'manual' || !matchesVerification(run, clicked)) return;
      const records = await currentRecords(run);
      if (records.find((r) => r.criterionId === clicked.criterionId)?.id !== recordId || clicked.verdict !== 'unverified') return;
      await db.records.add({
        ...clicked, id: uid('a_'), observed: note || (pass ? '用户确认通过' : '用户判定不通过'),
        verdict: pass ? 'pass' : 'fail', at: Math.max(Date.now(), clicked.at + 1),
      });
      await addEvent({ projectId: run.projectId, runId, type: 'verify', text: '人工验收 ' + clicked.criterionId + ' · ' + (pass ? '通过' : '不通过') });
      if (pass || run.source || run.fixRound >= MAX_FIX_ROUNDS) return { run, fix: false };
      const fixed = await patchRun(runId, {
        fixInProgress: true, fixRound: run.fixRound + 1, status: 'needs_fix', stage: 'fix',
        lastEvidence: '[' + clicked.criterionId + '] ' + clicked.title + '（人工验收不通过）\n用户说明：' + (note || '无'),
      });
      return { run: fixed, fix: true };
    });
    if (!confirmed) return;
    if (pass) await deliver(confirmed.run);
    else if (confirmed.fix) void driveRun(runId);
    else await failRun(confirmed.run, '人工验收未通过，候选版本未交付');
  });
}

/* ------------------------------------------------------------------ */
/* 交付 / 失败                                                         */
/* ------------------------------------------------------------------ */

async function currentRecords(run: Run) {
  return latestRecords(await db.records.where('runId').equals(run.id).filter((r) => matchesVerification(run, r)).toArray());
}

async function deliver(expected: Run) {
  const ws = new GitWorkspace(expected.projectId);
  const base = await ws.hasCommits() ? await ws.resolve('main') : null;
  if (base !== expected.baseSha) return failRun(expected, '当前已交付版本已变更，请基于当前版本重新运行');
  const run = await db.transaction('rw', [db.runs, db.messages, db.records], async () => {
    const current = await getRun(expected.id);
    if ((!EXECUTING.includes(current.status) && current.status !== 'awaiting_confirmation')
      || current.headSha !== expected.headSha || current.planRevision !== expected.planRevision
      || !hasCurrentVerification(current) || (await pendingSupplements(current.id)).length) return;
    const records = new Map((await currentRecords(current)).map((r) => [r.criterionId, r]));
    const passed = records.get('BUILD')?.verdict === 'pass' && records.get('RUNTIME')?.verdict === 'pass'
      && current.criteria?.every((c) => {
        const record = records.get(c.id);
        return record?.method === c.method && (record.verdict === 'pass'
          || (c.method === 'manual' && !c.required && record.verdict === 'unverified'));
      });
    if (!passed) return;
    return patchRun(current.id, { status: 'delivering', stage: 'deliver', error: undefined });
  });
  if (!run) return false;
  try {
    await finishDelivery(run);
  } catch (error) {
    const message = '交付暂停：' + (error as Error).message + '。重新打开项目以恢复交付。';
    await db.transaction('rw', [db.runs, db.events], async () => {
      if ((await getRun(run.id)).status !== 'delivering') return;
      await patchRun(run.id, { error: message });
      await addEvent({ projectId: run.projectId, runId: run.id, type: 'error', text: message });
    });
  }
  return true;
}

async function finishDelivery(run: Run) {
  const ws = new GitWorkspace(run.projectId);
  const sha = run.headSha!;
  const files = await ws.readTree(sha);
  const latest = await currentRecords(run);
  const calls = await db.calls.where('runId').equals(run.id).toArray();
  const report = {
    runId: run.id, version: `v${run.version}`, commitSha: sha, planRevision: run.planRevision, fixRounds: run.fixRound,
    source: run.source,
    records: latest.map(({ id, projectId, ...r }) => r),
    unverifiedOptional: latest.filter((r) => r.verdict === 'unverified' && !r.required).map((r) => r.criterionId),
    calls: calls.map((c) => ({ stage: c.stage, agent: c.agent, provider: c.servedBy ?? null, model: c.model, upstreamModel: c.upstreamModel ?? null, requestId: c.requestId, usage: c.usage, ttftMs: c.ttftMs, durationMs: c.durationMs, ok: c.ok })),
  };
  const reportPath = `/.atoms/reports/${run.id}.json`;
  let reportSha = run.reportSha;
  if (!reportSha) {
    const head = await ws.resolve(run.branch);
    if (head === sha) {
      const deliveredFiles = { ...files, [reportPath]: JSON.stringify(report, null, 2) };
      reportSha = await ws.commitSnapshot(run.branch, sha, deliveredFiles, `chore(v${run.version}): 验收报告 [run:${run.id}]`);
    } else {
      const [commit] = await ws.log(head, 1);
      const saved = await readJson<typeof report>(await ws.readTree(head), reportPath);
      if (commit?.commit.parent[0] !== sha || saved?.runId !== run.id
        || saved.commitSha !== sha || saved.planRevision !== run.planRevision) throw new Error('交付中断，报告提交与已验收候选不匹配');
      reportSha = head;
    }
    await ws.flush();
    await patchRun(run.id, { reportSha });
  }
  const tag = `v${run.version}`;
  const tagged = (await ws.listTags()).includes(tag);
  if (tagged && await ws.resolve(tag) !== reportSha) throw new Error(`交付标签 ${tag} 已指向其他提交`);
  const main = await ws.hasCommits() ? await ws.resolve('main') : null;
  if (main !== reportSha) {
    if (main !== run.baseSha) throw new Error('交付基线已变更');
    await ws.fastForwardMain(reportSha);
    await ws.flush();
  }
  if (!tagged) {
    await ws.tag(tag, reportSha);
    await ws.flush();
  }
  const deliveredSha = reportSha;
  const wallMs = Date.now() - run.startedAt;
  const replayOnly = calls.length > 0 && calls.every((call) => call.provider === 'replay');
  const tokens = calls.reduce((s, c) => s + (c.usage?.total_tokens || 0), 0);
  const unknown = calls.some((c) => c.ok && c.provider !== 'replay' && !c.usage);
  const models = [...new Set(calls.filter((c) => c.ok && c.provider !== 'replay').map(describeModel))];
  const usageLabel = run.source === 'code-edit' ? '0 tokens（手动修改）' : replayOnly ? '0 tokens（录制回放）'
    : tokens ? `${tokens.toLocaleString()} tokens${unknown ? '（部分调用未返回 usage）' : ''}` : '未知';
  const modelLabel = run.source === 'code-edit' ? '未调用' : replayOnly ? '录制回放' : models.join('、') || '未知';
  await db.transaction('rw', [db.runs, db.projects, db.events, db.messages], async () => {
    if ((await getRun(run.id)).status !== 'delivering') return;
    await db.projects.update(run.projectId, { currentVersion: run.version, updatedAt: Date.now(), mainNote: undefined });
    await patchRun(run.id, { status: 'delivered', deliveredSha, endedAt: Date.now(), wallMs, error: undefined });
    await addEvent({ projectId: run.projectId, runId: run.id, type: 'deliver', text: `main 快进到 ${short(deliveredSha)}，打 tag ${tag}` });
    await addMessage({
      projectId: run.projectId, role: 'agent', agent: 'orchestrator', kind: 'summary', runId: run.id,
      content: `${tag} 已交付 · commit ${short(deliveredSha)}\n验收：${latest.filter((r) => r.verdict === 'pass').length}/${latest.length} 通过${report.unverifiedOptional.length ? `（可选人工项未验证：${report.unverifiedOptional.join('、')}）` : ''}；修复 ${run.fixRound} 轮\n用量：${usageLabel}；耗时 ${(wallMs / 1000).toFixed(1)}s\n模型：${modelLabel}`,
    });
  });
  await ws.deleteBranch(run.branch);
  await ws.flush();
  await showMainPreview(run.projectId, deliveredSha, await ws.readTree(deliveredSha), [tag]);
  useUI.getState().bumpGit();
}

async function failRun(run: Run, reason: string) {
  const ws = new GitWorkspace(run.projectId);
  const failedBranch = `failed/v${run.version}/${run.id}`;
  const accepted = await db.transaction('rw', [db.runs, db.messages], async () => {
    const current = await getRun(run.id);
    if ((!EXECUTING.includes(current.status) && current.status !== 'awaiting_confirmation')
      || current.planRevision !== run.planRevision || (await pendingSupplements(run.id)).length) return false;
    await patchRun(run.id, { status: 'failed', error: reason, failedBranch: run.headSha ? failedBranch : undefined, endedAt: Date.now(), wallMs: Date.now() - run.startedAt });
    return true;
  });
  if (!accepted) return false;
  if (run.headSha) {
    await ws.setBranch(failedBranch, run.headSha);
  }
  await ws.deleteBranch(run.branch);
  await ws.flush();
  const project = await db.projects.get(run.projectId);
  const artifact = run.headSha ? `候选转为 ${failedBranch}，可在 Git 面板预览。` : '';
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'error', text: `交付失败：${reason}；${artifact}main 保持不变` });
  await addMessage({
    projectId: run.projectId, role: 'agent', agent: 'orchestrator', kind: 'error', runId: run.id,
    content: `v${run.version} 未交付：${reason}。\n${artifact}${project?.currentVersion ? `当前可用版本仍为 v${project.currentVersion}。` : '暂无可用版本，可修改方案后重试。'}`,
  });
  await restorePreviewToMain(run.projectId);
  useUI.getState().bumpGit();
  return true;
}

export function latestRecords(records: AcceptanceRecord[]) {
  const m = new Map<string, AcceptanceRecord>();
  for (const r of [...records].sort((a, b) => a.at - b.at)) m.set(r.criterionId, r);
  return [...m.values()];
}

/* ------------------------------------------------------------------ */
/* 打开项目时的一致性检查与对账                                        */
/* ------------------------------------------------------------------ */

export async function reconcileProject(projectId: string) {
  return withWorkspaceWrite(() => reconcileProjectState(projectId));
}

async function reconcileProjectState(projectId: string) {
  const ws = new GitWorkspace(projectId);
  await ws.init();
  const notes: string[] = [];
  const runs = await db.runs.where('projectId').equals(projectId).toArray();
  for (const run of runs) {
    if (controllers.has(run.id) || stopping.has(run.id)) continue;
    if (run.status === 'stopping') {
      await finalizeStop(run, '用户取消');
      continue;
    }
    if (run.status === 'delivering') {
      await finishDelivery(run);
      notes.push(`run ${run.id}：已恢复 v${run.version} 的交付`);
      continue;
    }
    const tags = await ws.listTags();
    const branches = await ws.listBranches();
    const tagName = `v${run.version}`;
    if (EXECUTING.includes(run.status) || (run.status === 'awaiting_confirmation' && run.stage === 'verify' && !run.changeRequest)) {
      if (tags.includes(tagName)) {
        const oid = await ws.resolve(tagName);
        const log = await ws.log(oid, 1);
        if (log[0]?.commit.message.includes(`[run:${run.id}]`)) {
          await patchRun(run.id, { status: 'delivered', stage: 'deliver', deliveredSha: oid, endedAt: Date.now() });
          notes.push(`run ${run.id}：tag ${tagName} 已存在但状态未写入，已标记为已交付`);
          continue;
        }
      }
      if (branches.includes(run.branch)) {
        const head = await ws.resolve(run.branch);
        const log = await ws.log(head, 1);
        if (head !== run.headSha && log[0]?.commit.message.includes(`[run:${run.id}]`) && !log[0].commit.message.startsWith('chore')) {
          const plan = await readJson<{ revision: number }>(await ws.readTree(head), '/.atoms/plan.json');
          if (plan?.revision === run.planRevision) {
            await patchRun(run.id, { headSha: head, candidateSha: head, generationRevision: plan.revision, fixInProgress: false, stage: 'verify' });
          }
          notes.push(`run ${run.id}：Git 提交 ${short(head)} 成功但运行状态未写入，已按提交对齐，可从验收继续`);
        }
      } else if (run.headSha) {
        await patchRun(run.id, { status: 'orphan', error: '候选分支不存在' });
        notes.push(`run ${run.id}：候选分支缺失，标记为孤立`);
        continue;
      }
      await db.transaction('rw', [db.runs, db.messages], async () => {
        for (const m of await pendingSupplements(run.id)) {
          if (m.supplementStatus === 'applying') await db.messages.update(m.id, { supplementStatus: 'queued' });
        }
        await patchRun(run.id, { status: 'interrupted', error: '页面刷新或关闭导致运行中断，可从检查点继续' });
      });
      notes.push(`run ${run.id}：运行被中断（阶段 ${run.stage}），可继续或查看失败产物`);
    }
    if (run.status === 'delivered' && !tags.includes(tagName)) notes.push(`run ${run.id}：记录为已交付但缺少 tag ${tagName}`);
  }
  const project = await db.projects.get(projectId);
  if (project && (await ws.hasCommits())) {
    const tags = await ws.listTags();
    const mainSha = await ws.resolve('main');
    const mainLog = await ws.log('main', 200);
    const onMain = new Set(mainLog.map((c) => c.oid));
    let best = 0;
    for (const t of tags) {
      const n = Number(t.replace(/^v/, ''));
      if (Number.isFinite(n) && onMain.has(await ws.resolve(t)) && n > best) best = n;
    }
    if (best !== project.currentVersion && !project.mainNote) {
      await db.projects.update(projectId, { currentVersion: best });
      notes.push(`当前版本指针与 tag 不一致，已按 main（${short(mainSha)}）上的 tag 修正为 v${best}`);
    }
  }
  for (const n of notes) await addEvent({ projectId, runId: 'reconcile', type: 'info', agent: '编排器', text: `对账：${n}` });
  return notes;
}

/* ------------------------------------------------------------------ */
/* Git 面板操作                                                        */
/* ------------------------------------------------------------------ */

export async function previewCommit(projectId: string, sha: string, label: string, currentTag?: string) {
  if (isWorkspaceBusy()) return;
  const ws = new GitWorkspace(projectId);
  const files = await ws.readTree(sha);
  const isMain = currentTag && await ws.resolve('main') === sha;
  if (isWorkspaceBusy() || useUI.getState().projectId !== projectId) return;
  if (isMain) await showMainPreview(projectId, sha, files, [currentTag], true);
  else {
    bridge.expect(null);
    useUI.getState().showPreview({ tag: { runId: 'view', sha, sessionId: uid('s') }, files, label, source: 'view' });
  }
  if (useUI.getState().projectId === projectId && !isWorkspaceBusy()) useUI.getState().setRightTab('preview');
}

export async function branchFrom(projectId: string, sha: string, name: string) {
  const ws = new GitWorkspace(projectId);
  const safe = name.trim().replace(/[^A-Za-z0-9_\-.]/g, '-') || short(sha);
  await ws.setBranch(`branch/${safe}`, sha);
  await addEvent({ projectId, runId: 'git', type: 'commit', text: `从 ${short(sha)} 创建分支 branch/${safe}（不影响 main）` });
  useUI.getState().bumpGit();
}

export async function restoreMain(projectId: string, sha: string, label: string) {
  return withWorkspaceWrite(() => restoreMainSnapshot(projectId, sha, label));
}

async function restoreMainSnapshot(projectId: string, sha: string, label: string) {
  const ws = new GitWorkspace(projectId);
  const newSha = await ws.restoreMainTo(sha, `revert(main): 恢复到 ${label} (${short(sha)}) [manual]`);
  await db.projects.update(projectId, { mainNote: `main 已恢复到 ${label}（新提交 ${short(newSha)}）`, updatedAt: Date.now() });
  await addEvent({ projectId, runId: 'git', type: 'commit', text: `在 main 上新建恢复提交 ${short(newSha)}，内容等同 ${label}；历史与 tag 均保留` });
  await addMessage({ projectId, role: 'system', kind: 'text', content: `已把当前版本恢复到 ${label}：在 main 上新增提交 ${short(newSha)}，未改写历史、未删除任何 tag。后续增量开发将基于该提交。` });
  await restorePreviewToMain(projectId);
  useUI.getState().bumpGit();
}

export async function readProjectFiles(projectId: string, ref: string) {
  return appFiles(await new GitWorkspace(projectId).readTree(ref));
}
