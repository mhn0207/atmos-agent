import type { ZodType } from 'zod';
import {
  AcceptanceSchema, ArchSchema, IdeationSchema, LOCAL_RELAY_APP_NOTE, acceptancePrompt, architectPrompt, engineerPrompt, engineerTask, fixTask,
  parseWith, productIdeationPrompt, protocolRetry, type ArchSpec, type Criterion, type PlanSpec,
} from './agents';
import { bridge } from './bridge';
import { parseChangeSet, validateChangeSet } from './changeset';
import {
  addEvent, addMessage, db, getLlmSettings, uid, type AcceptanceRecord, type Draft, type Run, type RunStatus, type Stage,
} from './db';
import { REPLAYS, EXAMPLES } from './examples';
import { ATOMS_AI_FILE, isEditableAppFile } from './capabilities';
import { GitWorkspace, appFiles, applyOps, type FileMap, type FileOp } from './gitws';
import { LlmError, callWithRetry, usesLocalRelay, type ChatMsg } from './llm';
import { useUI } from './store';
import type { PreviewTag } from './preview';
import { selectionContext } from './visual-edit';

export const MAX_FIX_ROUNDS = 3;
export const RELOAD_LIMITATION = '｜限制：reload 通过卸载并重新挂载 App 模拟刷新，localStorage 保留，但模块级变量不会重置，并非真实页面重载';
export const short = (sha?: string | null) => (sha ? sha.slice(0, 7) : '—');
export const llmEndpoint = () => `${window.location.origin}/api/v1/llm/app-chat`;

class CancelledError extends Error {}
class ProtocolError extends Error {
  constructor(public errors: string[]) { super(errors.join('; ')); }
}

const controllers = new Map<string, AbortController>();
export const isRunActive = (runId: string) => controllers.has(runId);
let writingWorkspace = false;

export const isWorkspaceBusy = () => writingWorkspace || controllers.size > 0;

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
async function checkpoint(run: Run, stage: Stage, note: string, extra: Partial<Run> = {}) {
  const cps = [...(run.checkpoints || []), { stage, at: Date.now(), note }];
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'stage', text: `检查点 · ${note}` });
  return patchRun(run.id, { ...extra, checkpoints: cps });
}
function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new CancelledError('已取消');
}

/* ------------------------------------------------------------------ */
/* Agent 调用                                                          */
/* ------------------------------------------------------------------ */

interface CallCtx { projectId: string; runId: string; stage: string; agent: string; signal?: AbortSignal; replayText?: string }

async function agentCall(ctx: CallCtx, messages: ChatMsg[], maxTokens: number, toUi: 'stream' | 'ideation' = 'stream'): Promise<string> {
  const ui = useUI.getState();
  if (toUi === 'stream') ui.streamStart({ runId: ctx.runId, agent: ctx.agent, stage: ctx.stage });
  const append = (d: string) => (toUi === 'stream' ? useUI.getState().streamAppend(d) : useUI.getState().setIdeation(useUI.getState().ideationText + d, true));
  const started = performance.now();

  if (ctx.replayText !== undefined) {
    const text = ctx.replayText;
    for (let i = 0; i < text.length; i += 220) {
      ensureActive(ctx.signal);
      append(text.slice(i, i + 220));
      await sleep(12);
    }
    await db.calls.add({
      id: uid('c_'), runId: ctx.runId, projectId: ctx.projectId, stage: ctx.stage, agent: ctx.agent, model: '录制回放', provider: 'replay',
      requestId: 'replay', usage: null, usageSource: 'unknown', ttftMs: 0, durationMs: Math.round(performance.now() - started), ok: true, createdAt: Date.now(),
    });
    return text;
  }

  const settings = await getLlmSettings();
  const model = settings.provider === 'custom' ? settings.custom.model : settings.builtinModel;
  await addEvent({ projectId: ctx.projectId, runId: ctx.runId, type: 'call', agent: ctx.agent, text: `${ctx.agent} 调用模型 ${model}（${settings.provider === 'custom' ? '自定义接口' : '平台内置'}）` });
  try {
    const r = await callWithRetry(settings, messages, maxTokens, {
      signal: ctx.signal,
      onDelta: append,
      onReasoning: (d) => toUi === 'stream' && useUI.getState().reasoningAppend(d),
      onRetry: (n, e) => { addEvent({ projectId: ctx.projectId, runId: ctx.runId, type: 'retry', text: `环境错误（${e.code}）：${e.message}，第 ${n}/2 次退避重试，不消耗修复预算` }); },
    });
    await db.calls.add({
      id: uid('c_'), runId: ctx.runId, projectId: ctx.projectId, stage: ctx.stage, agent: ctx.agent, model: r.model, provider: settings.provider,
      upstreamModel: r.upstreamModel ?? null, servedBy: r.provider ?? null,
      requestId: r.requestId, usage: r.usage, usageSource: r.usageSource, ttftMs: r.ttftMs, durationMs: r.durationMs, ok: true, createdAt: Date.now(),
    });
    await addEvent({
      projectId: ctx.projectId, runId: ctx.runId, type: 'call', agent: ctx.agent,
      text: `${ctx.agent} 调用完成 · request ${r.requestId || '—'} · 提供方 ${providerLabel(r.provider)} · 请求模型 ${r.model} · 实际模型 ${r.upstreamModel || '未返回'} · usage ${r.usage?.total_tokens ?? '未知'} tok · TTFT ${r.ttftMs ?? '—'}ms · ${r.durationMs}ms`,
    });
    ensureActive(ctx.signal);
    return r.content;
  } catch (e) {
    const err = e instanceof LlmError ? e : new LlmError('network', String((e as Error)?.message || e));
    await db.calls.add({
      id: uid('c_'), runId: ctx.runId, projectId: ctx.projectId, stage: ctx.stage, agent: ctx.agent, model, provider: settings.provider,
      requestId: '', usage: null, usageSource: 'unknown', ttftMs: null, durationMs: Math.round(performance.now() - started), ok: false, error: `${err.code}: ${err.message}`, createdAt: Date.now(),
    });
    if (err.code === 'aborted' || ctx.signal?.aborted) throw new CancelledError('已取消');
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

export async function sendIdeation(projectId: string, text: string, fast = false) {
  const ui = useUI.getState();
  await addMessage({ projectId, role: 'user', content: text });
  const project = await db.projects.get(projectId);
  if (!project) return;
  const delivered = project.currentVersion > 0 ? await deliveredContext(projectId) : null;
  const draft = await db.drafts.get(projectId);
  const history = (await db.messages.where('projectId').equals(projectId).sortBy('createdAt'))
    .filter((m) => m.role === 'user' || (m.role === 'agent' && m.agent === 'product' && m.kind === 'text') || m.kind === 'summary' || m.kind === 'change_request')
    .slice(-16)
    .map<ChatMsg>((m) => (m.role === 'user' ? { role: 'user', content: m.content } : { role: 'assistant', content: m.raw || m.content }));
  const localRelay = usesLocalRelay(await getLlmSettings());
  let system = productIdeationPrompt(fast || project.mode === 'fast', localRelay);
  if (delivered?.plan) system += `\n\n## 增量版本\n当前已交付 v${project.currentVersion}，方案如下：${JSON.stringify(delivered.plan)}\n用户的新需求在已有代码上增量实现：输出更新后的完整 plan（保留已交付功能，scope 追加新功能并在开头写明本版目标），roadmap 去掉已完成项。`;
  if (draft && draft.status === 'draft') system += `\n\n## 当前方案卡（修订 ${draft.revision}${draft.editedByUser ? '，用户手动编辑过，以此为准' : ''}）\n${JSON.stringify(draft.plan)}`;

  ui.setIdeation('', true);
  const ctx: CallCtx = { projectId, runId: `ideation-${projectId}`, stage: 'ideation', agent: '产品' };
  try {
    const { data, raw } = await agentJson(ctx, IdeationSchema, [{ role: 'system', content: system }, ...history], 6000, 'ideation');
    await addMessage({ projectId, role: 'agent', agent: 'product', kind: 'text', content: data.reply, options: (data.options || []).filter((o) => o.label).map((o) => ({ label: o.label as string, impact: o.impact })), raw });
    if (data.ready && data.plan) {
      if (localRelay) await addMessage({ projectId, role: 'system', kind: 'text', content: `提示：${LOCAL_RELAY_APP_NOTE}如需真实模型回复，可在方案卡中改选“真实模型”档（需平台内置 AI 可用）。` });
      const kind = project.currentVersion > 0 ? 'incremental' : 'initial';
      const userTexts = (await db.messages.where('projectId').equals(projectId).sortBy('createdAt')).filter((m) => m.role === 'user').slice(-3).map((m) => m.content);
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
    const pendingEdit = await db.runs.where('projectId').equals(projectId)
      .filter((r) => !!r.source && r.status === 'awaiting_confirmation').first();
    if (pendingEdit) {
      await addMessage({ projectId, role: 'system', kind: 'error', content: '请先完成或取消当前修改的人工验收。' });
      return;
    }
    await db.drafts.put({ ...d, status: 'confirmed', updatedAt: Date.now() });
    await addMessage({ projectId, role: 'system', kind: 'text', content: `已确认方案卡修订 ${d.revision}，开始执行：产品（验收标准）→ 架构师 → 工程师 → 测试 → 交付。` });
    return startRun(projectId, d);
  });
}

/** 从内置示例创建项目（录制回放） */
export async function createExampleProject(exampleId: string) {
  const ex = EXAMPLES.find((e) => e.id === exampleId)!;
  const id = uid('p_');
  await db.projects.add({ id, name: ex.plan.title, createdAt: Date.now(), updatedAt: Date.now(), currentVersion: 0, mode: 'ideation', example: ex.id, scopedPreviewStorage: true });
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
  const run: Run = {
    id, projectId, version, kind: hasMain ? 'incremental' : 'initial', baseSha, baseVersion: draft.baseVersion,
    branch: `candidate/v${version}/${id}`, status: 'running', stage: 'acceptance', plan: draft.plan, planRevision: draft.revision,
    goal: draft.runGoal || draft.plan.goal, fixRound: 0, checkpoints: [], replay: draft.replay, startedAt: Date.now(),
  };
  await db.runs.add(run);
  if (baseSha) await ws.setBranch(run.branch, baseSha);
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
      .filter((r) => ['awaiting_confirmation', 'interrupted', 'running', 'awaiting_preview', 'needs_fix'].includes(r.status)).first();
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

export async function cancelRun(runId: string) {
  controllers.get(runId)?.abort();
  bridge.cancelAll();
  const run = await getRun(runId);
  if (!controllers.has(runId)) await finalizeStop(run, 'cancelled', '用户取消');
}

async function finalizeStop(run: Run, status: RunStatus, reason: string) {
  const ws = new GitWorkspace(run.projectId);
  let failedBranch: string | undefined;
  const branches = await ws.listBranches();
  if (run.headSha && branches.includes(run.branch)) {
    failedBranch = `failed/v${run.version}/${run.id}`;
    await ws.setBranch(failedBranch, await ws.resolve(run.branch));
    await ws.deleteBranch(run.branch);
  } else if (branches.includes(run.branch)) {
    await ws.deleteBranch(run.branch);
  }
  await patchRun(run.id, { status, error: reason, failedBranch, endedAt: Date.now(), wallMs: Date.now() - run.startedAt });
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'error', text: `run ${status === 'cancelled' ? '已取消' : '失败'}：${reason}${failedBranch ? `，候选产物保留在 ${failedBranch}` : ''}；main 未改变` });
  await restorePreviewToMain(run.projectId);
  useUI.getState().bumpGit();
}

export async function restorePreviewToMain(projectId: string) {
  const ws = new GitWorkspace(projectId);
  if (!(await ws.hasCommits())) return;
  const sha = await ws.resolve('main');
  const files = await ws.readTree(sha);
  const tags = (await ws.tagMap())[sha] || [];
  await showMainPreview(projectId, sha, files, tags);
}

async function showMainPreview(projectId: string, sha: string, files: FileMap, tags: string[]) {
  const project = await db.projects.get(projectId);
  if (useUI.getState().projectId !== projectId) return;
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
    const run = await getRun(runId);
    const ws = new GitWorkspace(run.projectId);
    const branches = await ws.listBranches();
    if (run.source === 'visual-edit' && await ws.resolve('main') !== run.baseSha) {
      await failRun(run, '当前版本已变更，请在当前版本重新圈选');
      return;
    }
    if (!branches.includes(run.branch) && run.baseSha) await ws.setBranch(run.branch, run.baseSha);
    await addEvent({ projectId: run.projectId, runId, type: 'info', text: `从检查点继续：${run.checkpoints.at(-1)?.note || '起点'}` });
    await patchRun(runId, { status: 'running', error: undefined });
    void driveRun(runId);
  });
}

async function driveRun(runId: string) {
  const ac = new AbortController();
  controllers.set(runId, ac);
  const signal = ac.signal;
  try {
    let run = await patchRun(runId, { status: 'running' });
    if (!run.criteria) run = await stageAcceptance(run, signal);
    if (!run.arch) {
      run = await stageArchitect(run, signal);
      if (run.status === 'awaiting_confirmation') return;
    }
    if (!run.headSha) run = run.source === 'code-edit' ? await stageCodeEdit(run, signal) : await stageEngineer(run, signal);
    for (;;) {
      ensureActive(signal);
      run = await getRun(runId);
      if (run.fixInProgress) {
        const ok = await stageFix(run, signal);
        if (!ok) {
          run = await getRun(runId);
          if (run.fixRound >= MAX_FIX_ROUNDS) return await failRun(run, '修复预算（3 轮）用尽：工程师输出未通过协议校验');
          await patchRun(runId, { fixRound: run.fixRound + 1 });
        }
        continue;
      }
      const v = await stageVerify(run, signal);
      run = await getRun(runId);
      if (v.result === 'pass') return await deliver(run);
      if (v.result === 'manual') {
        await patchRun(runId, { status: 'awaiting_confirmation', stage: 'verify' });
        await addMessage({ projectId: run.projectId, role: 'agent', agent: 'tester', kind: 'text', runId, content: '自动检查全部通过，还有必须人工确认的验收项。请在「验收」面板逐条确认后交付。' });
        return;
      }
      if (run.source === 'code-edit') return await failRun(run, '手动修改未通过验收，可继续编辑后重新提交');
      if (run.source === 'visual-edit') return await failRun(run, '圈选修改未通过验收，可重新圈选后再试');
      if (run.fixRound >= MAX_FIX_ROUNDS) return await failRun(run, `修复预算（${MAX_FIX_ROUNDS} 轮）用尽，验收仍未通过`);
      const round = run.fixRound + 1;
      await patchRun(runId, { status: 'needs_fix', stage: 'fix', fixInProgress: true, fixRound: round, lastEvidence: v.evidence });
      await addEvent({ projectId: run.projectId, runId, type: 'fix', agent: '测试', text: `验收未通过，交回工程师，进入第 ${round}/${MAX_FIX_ROUNDS} 轮修复` });
    }
  } catch (e) {
    const run = await getRun(runId);
    if (e instanceof CancelledError || signal.aborted) {
      await finalizeStop(run, 'cancelled', '用户取消，未完成的流式输出已丢弃，不提交');
    } else if (e instanceof LlmError) {
      const msg = friendlyLlmError(e);
      await patchRun(runId, { status: 'interrupted', error: msg });
      await addEvent({ projectId: run.projectId, runId, type: 'error', text: `环境/模型问题，run 已暂停（不消耗修复预算）：${msg}` });
      await addMessage({ projectId: run.projectId, role: 'system', kind: 'error', runId, content: `运行暂停：${msg}。可在运行面板点击「继续」从检查点恢复。` });
    } else {
      await patchRun(runId, { status: 'interrupted', error: (e as Error).message });
      await addEvent({ projectId: run.projectId, runId, type: 'error', text: `运行异常：${(e as Error).message}` });
    }
  } finally {
    controllers.delete(runId);
    useUI.getState().bumpGit();
  }
}

async function stageAcceptance(run: Run, signal: AbortSignal) {
  run = await patchRun(run.id, { stage: 'acceptance' });
  const prior = run.kind === 'incremental' ? (await deliveredContext(run.projectId))?.criteria || null : null;
  const replay = run.replay ? REPLAYS[run.replay]?.acceptance : undefined;
  const { data } = await agentJson(
    { projectId: run.projectId, runId: run.id, stage: 'acceptance', agent: '产品', signal, replayText: replay },
    AcceptanceSchema,
    [{ role: 'system', content: '你只输出 JSON。' }, { role: 'user', content: acceptancePrompt(run.plan, prior, run.goal) }],
    6000,
  );
  const criteria = data.criteria.map((c) => ({ ...c, regression: prior ? prior.some((p) => p.id === c.id) || c.regression : false }));
  await addMessage({ projectId: run.projectId, role: 'agent', agent: 'product', kind: 'text', runId: run.id, content: `已把方案细化为 ${criteria.length} 条验收标准（${criteria.filter((c) => c.method === 'auto_dom').length} 条自动断言${prior ? `，其中 ${criteria.filter((c) => c.regression).length} 条为回归标准` : ''}），交给架构师。` });
  return checkpoint(run, 'acceptance', '验收标准已生成', { criteria });
}

async function stageArchitect(run: Run, signal: AbortSignal) {
  run = await patchRun(run.id, { stage: 'architect' });
  const base = run.baseSha ? await new GitWorkspace(run.projectId).readTree(run.baseSha) : null;
  const replay = run.replay ? REPLAYS[run.replay]?.architect : undefined;
  const { data } = await agentJson(
    { projectId: run.projectId, runId: run.id, stage: 'architect', agent: '架构师', signal, replayText: replay },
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
    await addMessage({ projectId: run.projectId, role: 'agent', agent: 'architect', kind: 'change_request', runId: run.id, content: `方案变更请求：${cr.reason}\n影响：${cr.impact}`, options: cr.options.map((o) => ({ label: o })) });
    return checkpoint(run, 'architect', '架构师提出方案变更请求，等待用户确认', { status: 'awaiting_confirmation', changeRequest: cr });
  }
  await addMessage({ projectId: run.projectId, role: 'agent', agent: 'architect', kind: 'text', runId: run.id, content: `架构确定：${data.files.length} 个文件，依赖 ${data.dependencies.join('、') || 'react'}；存储：${data.storage || '内存'}。` });
  return checkpoint(run, 'architect', '架构设计完成', { arch: data });
}

export async function resolveChangeRequest(runId: string, option: string) {
  const run = await getRun(runId);
  await patchRun(runId, { status: 'cancelled', error: '方案变更', endedAt: Date.now() });
  const ws = new GitWorkspace(run.projectId);
  if ((await ws.listBranches()).includes(run.branch)) await ws.deleteBranch(run.branch);
  const d = await db.drafts.get(run.projectId);
  if (d) await db.drafts.put({ ...d, status: 'draft' });
  await sendIdeation(run.projectId, `架构师反馈无法按原方案交付：${run.changeRequest?.reason}。我选择：${option}。请据此更新方案卡。`);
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
  const sha = await ws.commitSnapshot(run.branch, run.baseSha, files, `feat(v${run.version}): 手动修改代码 [run:${run.id}]`);
  return checkpoint(run, 'engineer', `手动修改已提交 ${short(sha)}`, { headSha: sha, candidateSha: sha, codeEdits: undefined, stage: 'verify' });
}

/** 解析 + 校验 + 一次协议重试；返回完整的下一版文件快照 */
async function produceChangeSet(run: Run, base: FileMap, messages: ChatMsg[], stage: 'engineer' | 'fix', signal: AbortSignal,
  { replayText, allowedUpdates }: { replayText?: string; allowedUpdates?: FileMap } = {},
) {
  const ctx: CallCtx = { projectId: run.projectId, runId: run.id, stage, agent: '工程师', signal, replayText };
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
    await addEvent({ projectId: run.projectId, runId: run.id, type: 'retry', agent: '工程师', text: `ChangeSet 校验失败（${errors.length} 项），整体不写入：${errors.slice(0, 3).join('；')}` });
    if (attempt >= 1 || replayText !== undefined) throw new ProtocolError(errors);
    text = await agentCall(ctx, [...messages, { role: 'assistant', content: text }, { role: 'user', content: protocolRetry(errors) }], 16000);
  }
}

async function stageEngineer(run: Run, signal: AbortSignal) {
  run = await patchRun(run.id, { stage: 'engineer' });
  const ws = new GitWorkspace(run.projectId);
  const snapshot = run.baseSha ? await ws.readTree(run.baseSha) : {};
  const selection = run.source === 'visual-edit' ? selectionContext(snapshot, run.selectionId ?? '') : null;
  const base: FileMap = selection ? snapshot : { ...snapshot, '/src/lib/atomsAi.ts': ATOMS_AI_FILE };
  const task = selection
    ? visualEditTask(run.goal, selection, run.criteria!)
    : engineerTask(run.plan, run.criteria!, run.arch!, run.baseSha ? base : null, run.goal);
  const replay = run.replay ? REPLAYS[run.replay]?.engineer : undefined;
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
  ensureActive(signal);
  const files = { ...result.next, ...metaFiles(run, run.arch!) };
  const msg = `feat(v${run.version}): ${result.parsed.summary || '生成应用'} [run:${run.id}]`;
  const parent = run.baseSha && !selection ? run.branch : run.baseSha;
  const sha = await ws.commitSnapshot(run.branch, parent, files, msg);
  const counts = { create: 0, update: 0, delete: 0 } as Record<string, number>;
  result.parsed.ops.forEach((o) => counts[o.op]++);
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'commit', agent: '工程师', text: `提交 ${short(sha)} 到 ${run.branch}：新增 ${counts.create}、修改 ${counts.update}、删除 ${counts.delete} 个文件` });
  await addMessage({ projectId: run.projectId, role: 'agent', agent: 'engineer', kind: 'text', runId: run.id, content: `${result.parsed.summary || '代码已生成'}（${result.parsed.ops.length} 个文件变更，commit ${short(sha)}）` });
  useUI.getState().bumpGit();
  return checkpoint(run, 'engineer', `代码已提交 ${short(sha)}`, { headSha: sha, candidateSha: sha, stage: 'verify' });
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
  run = await patchRun(run.id, { stage: 'fix', status: 'running' });
  const ws = new GitWorkspace(run.projectId);
  const base = await ws.readTree(run.headSha!);
  const replayList = run.replay ? REPLAYS[run.replay]?.fixes : undefined;
  const replay = replayList ? replayList[Math.min(run.fixRound - 1, replayList.length - 1)] : undefined;
  try {
    const result = await produceChangeSet(run, base, [
      { role: 'system', content: engineerPrompt() },
      { role: 'user', content: fixTask(run.fixRound, run.lastEvidence || '', base, run.criteria!) },
    ], 'fix', signal, { replayText: replay });
    ensureActive(signal);
    const msg = `fix(v${run.version}): ${result.parsed.summary || '修复验收问题'}（第 ${run.fixRound}/${MAX_FIX_ROUNDS} 轮）[run:${run.id}]`;
    const sha = await ws.commitSnapshot(run.branch, run.branch, { ...result.next, ...metaFiles(run, run.arch!) }, msg);
    await addEvent({ projectId: run.projectId, runId: run.id, type: 'commit', agent: '工程师', text: `修复提交 ${short(sha)}：${result.parsed.summary}` });
    await addMessage({ projectId: run.projectId, role: 'agent', agent: 'engineer', kind: 'text', runId: run.id, content: `第 ${run.fixRound} 轮修复：${result.parsed.summary || '已修复'}（commit ${short(sha)}），重跑全部检查。` });
    useUI.getState().bumpGit();
    await checkpoint(run, 'fix', `第 ${run.fixRound} 轮修复已提交 ${short(sha)}`, { headSha: sha, fixInProgress: false, stage: 'verify' });
    return true;
  } catch (e) {
    if (e instanceof ProtocolError) {
      await patchRun(run.id, { lastEvidence: `上一轮修复输出未通过协议校验：\n${e.errors.join('\n')}\n\n原始验收证据：\n${run.lastEvidence}` });
      return false;
    }
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* 验收                                                                */
/* ------------------------------------------------------------------ */

interface VerifyOutcome { result: 'pass' | 'fail' | 'manual'; evidence: string }

async function stageVerify(run: Run, signal: AbortSignal): Promise<VerifyOutcome> {
  const ws = new GitWorkspace(run.projectId);
  const sha = run.headSha!;
  const files = await ws.readTree(sha);
  const criteria = run.criteria || [];
  const recs: AcceptanceRecord[] = [];
  const rec = (r: Omit<AcceptanceRecord, 'id' | 'runId' | 'projectId' | 'commitSha' | 'round' | 'at'>) =>
    recs.push({ ...r, id: uid('a_'), runId: run.id, projectId: run.projectId, commitSha: sha, round: run.fixRound, at: Date.now() });

  let tag: PreviewTag | null = null;
  let build = null as Awaited<ReturnType<typeof bridge.wait>>;
  for (let attempt = 0; attempt < 3 && !build; attempt++) {
    ensureActive(signal);
    if (attempt > 0) await addEvent({ projectId: run.projectId, runId: run.id, type: 'retry', text: `预览打包超时（bundler/CDN），第 ${attempt}/2 次重新加载，不消耗修复预算` });
    tag = { runId: run.id, sha, sessionId: uid('s') };
    bridge.expect(tag);
    await patchRun(run.id, { status: 'awaiting_preview', stage: 'verify', previewSessionId: tag.sessionId });
    useUI.getState().showPreview({ tag, files, label: `${run.branch} @ ${short(sha)}`, source: 'run' });
    useUI.getState().setRightTab('preview');
    await addEvent({ projectId: run.projectId, runId: run.id, type: 'verify', agent: '测试', text: `加载预览会话 ${tag.sessionId}（commit ${short(sha)}），等待构建事件` });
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
      await addEvent({ projectId: run.projectId, runId: run.id, type: 'verify', agent: '测试', text: `执行 ${autoCriteria.length} 条 DOM 断言` });
      const results = await bridge.runTests(tag, autoCriteria.map((c) => ({ criterionId: c.id, steps: c.steps as any })), 120000);
      ensureActive(signal);
      for (const c of autoCriteria) {
        const r = results?.find((x) => x.criterionId === c.id);
        const reloadNote = c.steps.some((s: any) => s.action === 'reload') ? RELOAD_LIMITATION : '';
        rec({ criterionId: c.id, title: c.title, method: 'auto_dom', required: c.required, regression: c.regression, action: c.steps.map((s: any) => `${s.action}${s.target ? ' ' + s.target : ''}${s.value ? `="${s.value}"` : ''}${s.text ? ` "${s.text}"` : ''}${s.count != null ? ` =${s.count}` : ''}`).join(' → '), observed: (r ? r.observed : '断言执行超时') + reloadNote, verdict: r ? (r.pass ? 'pass' : 'fail') : 'fail' });
      }
    }
  }
  const prevManual = await db.records.where('runId').equals(run.id).filter((r) => r.method === 'manual' && r.commitSha === sha).toArray();
  for (const c of manualCriteria) {
    const p = prevManual.find((m) => m.criterionId === c.id && m.verdict !== 'unverified');
    rec({ criterionId: c.id, title: c.title, method: 'manual', required: c.required, regression: c.regression, action: c.manualHow || '人工检查', observed: p ? p.observed : '等待人工确认', verdict: p ? p.verdict : 'unverified' });
  }
  await db.records.bulkAdd(recs);
  await patchRun(run.id, { lastVerifiedSha: sha });

  const failed = recs.filter((r) => r.verdict === 'fail');
  const autoPass = failed.length === 0 && recs.filter((r) => r.method !== 'manual').every((r) => r.verdict === 'pass');
  const passCount = recs.filter((r) => r.verdict === 'pass').length;
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'verify', agent: '测试', text: `验收 ${short(sha)}：通过 ${passCount}，失败 ${failed.length}，未验证 ${recs.length - passCount - failed.length}` });
  if (!autoPass) {
    const evidence = failed.map((r) => `[${r.criterionId}] ${r.title}（${r.method}）\n动作：${r.action}\n观察：${r.observed}`).join('\n\n');
    return { result: 'fail', evidence };
  }
  const blockingManual = recs.filter((r) => r.method === 'manual' && r.required && r.verdict !== 'pass');
  return { result: blockingManual.length ? 'manual' : 'pass', evidence: '' };
}

export async function confirmManual(runId: string, criterionId: string, pass: boolean, note: string) {
  return withWorkspaceWrite(() => recordManualConfirmation(runId, criterionId, pass, note));
}

async function recordManualConfirmation(runId: string, criterionId: string, pass: boolean, note: string) {
  const run = await getRun(runId);
  const sha = run.lastVerifiedSha || run.headSha!;
  const c = run.criteria?.find((x) => x.id === criterionId);
  if (!c) return;
  await db.records.add({ id: uid('a_'), runId, projectId: run.projectId, commitSha: sha, round: run.fixRound, criterionId, title: c.title, method: 'manual', required: c.required, regression: c.regression, action: c.manualHow || '人工检查', observed: note || (pass ? '用户确认通过' : '用户判定不通过'), verdict: pass ? 'pass' : 'fail', at: Date.now() });
  await addEvent({ projectId: run.projectId, runId, type: 'verify', text: `人工验收 ${criterionId}：${pass ? '通过' : '不通过'}` });
  if (run.status !== 'awaiting_confirmation' || run.stage !== 'verify') return;
  if (!pass) {
    if (run.source === 'code-edit') return failRun(run, '手动修改未通过人工验收，可继续编辑后重新提交');
    if (run.source === 'visual-edit') return failRun(run, '圈选修改未通过人工验收，可重新圈选后再试');
    if (run.fixRound >= MAX_FIX_ROUNDS) return failRun(run, '人工验收不通过，且修复预算已用尽');
    await patchRun(runId, { fixInProgress: true, fixRound: run.fixRound + 1, status: 'needs_fix', stage: 'fix', lastEvidence: `[${criterionId}] ${c.title}（人工验收不通过）\n用户说明：${note || '无'}` });
    void driveRun(runId);
    return;
  }
  const records = await db.records.where('runId').equals(runId).filter((r) => r.commitSha === sha && r.method === 'manual').toArray();
  const allOk = (run.criteria || []).filter((x) => x.method === 'manual' && x.required).every((x) => records.some((r) => r.criterionId === x.id && r.verdict === 'pass'));
  if (allOk) await deliver(await getRun(runId));
}

/* ------------------------------------------------------------------ */
/* 交付 / 失败                                                         */
/* ------------------------------------------------------------------ */

async function deliver(run: Run) {
  const ws = new GitWorkspace(run.projectId);
  const sha = run.headSha!;
  const files = await ws.readTree(sha);
  const records = await db.records.where('runId').equals(run.id).toArray();
  const latest = latestRecords(records.filter((r) => r.commitSha === sha));
  const calls = await db.calls.where('runId').equals(run.id).toArray();
  const report = {
    runId: run.id, version: `v${run.version}`, commitSha: sha, planRevision: run.planRevision, fixRounds: run.fixRound,
    source: run.source,
    records: latest.map(({ id, projectId, ...r }) => r),
    unverifiedOptional: latest.filter((r) => r.verdict === 'unverified' && !r.required).map((r) => r.criterionId),
    calls: calls.map((c) => ({ stage: c.stage, agent: c.agent, provider: c.servedBy ?? null, model: c.model, upstreamModel: c.upstreamModel ?? null, requestId: c.requestId, usage: c.usage, ttftMs: c.ttftMs, durationMs: c.durationMs, ok: c.ok })),
  };
  const deliveredFiles = { ...files, [`/.atoms/reports/${run.id}.json`]: JSON.stringify(report, null, 2) };
  const reportSha = await ws.commitSnapshot(run.branch, run.branch, deliveredFiles, `chore(v${run.version}): 验收报告 [run:${run.id}]`);
  await ws.fastForwardMain(reportSha);
  await ws.tag(`v${run.version}`, reportSha);
  await ws.deleteBranch(run.branch);
  await db.projects.update(run.projectId, { currentVersion: run.version, updatedAt: Date.now(), mainNote: undefined });
  const wallMs = Date.now() - run.startedAt;
  await patchRun(run.id, { status: 'delivered', stage: 'deliver', deliveredSha: reportSha, reportSha, endedAt: Date.now(), wallMs });
  const replayOnly = calls.length > 0 && calls.every((call) => call.provider === 'replay');
  const tokens = calls.reduce((s, c) => s + (c.usage?.total_tokens || 0), 0);
  const unknown = calls.some((c) => c.ok && c.provider !== 'replay' && !c.usage);
  const models = [...new Set(calls.filter((c) => c.ok && c.provider !== 'replay').map(describeModel))];
  const usageLabel = run.source === 'code-edit' ? '0 tokens（手动修改）' : replayOnly ? '0 tokens（录制回放）'
    : tokens ? `${tokens.toLocaleString()} tokens${unknown ? '（部分调用未返回 usage）' : ''}` : '未知';
  const modelLabel = run.source === 'code-edit' ? '未调用' : replayOnly ? '录制回放' : models.join('、') || '未知';
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'deliver', text: `main 快进到 ${short(reportSha)}，打 tag v${run.version}` });
  await addMessage({
    projectId: run.projectId, role: 'agent', agent: 'orchestrator', kind: 'summary', runId: run.id,
    content: `v${run.version} 已交付 · commit ${short(reportSha)}\n验收：${latest.filter((r) => r.verdict === 'pass').length}/${latest.length} 通过${report.unverifiedOptional.length ? `（可选人工项未验证：${report.unverifiedOptional.join('、')}）` : ''}；修复 ${run.fixRound} 轮\n用量：${usageLabel}；耗时 ${(wallMs / 1000).toFixed(1)}s\n模型：${modelLabel}`,
  });
  bridge.expect(null);
  await showMainPreview(run.projectId, reportSha, deliveredFiles, [`v${run.version}`]);
  useUI.getState().bumpGit();
}

async function failRun(run: Run, reason: string) {
  const ws = new GitWorkspace(run.projectId);
  const failedBranch = `failed/v${run.version}/${run.id}`;
  if (run.headSha) {
    await ws.setBranch(failedBranch, run.headSha);
  }
  await ws.deleteBranch(run.branch);
  await patchRun(run.id, { status: 'failed', error: reason, failedBranch: run.headSha ? failedBranch : undefined, endedAt: Date.now(), wallMs: Date.now() - run.startedAt });
  const project = await db.projects.get(run.projectId);
  const artifact = run.headSha ? `候选转为 ${failedBranch}，可在 Git 面板预览。` : '';
  await addEvent({ projectId: run.projectId, runId: run.id, type: 'error', text: `交付失败：${reason}；${artifact}main 保持不变` });
  await addMessage({
    projectId: run.projectId, role: 'agent', agent: 'orchestrator', kind: 'error', runId: run.id,
    content: `v${run.version} 未交付：${reason}。\n${artifact}${project?.currentVersion ? `当前可用版本仍为 v${project.currentVersion}。` : '暂无可用版本，可修改方案后重试。'}`,
  });
  await restorePreviewToMain(run.projectId);
  useUI.getState().bumpGit();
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
  const ws = new GitWorkspace(projectId);
  await ws.init();
  const branches = await ws.listBranches();
  const tags = await ws.listTags();
  const notes: string[] = [];
  const runs = await db.runs.where('projectId').equals(projectId).toArray();
  for (const run of runs) {
    if (controllers.has(run.id)) continue;
    const tagName = `v${run.version}`;
    if (['running', 'awaiting_preview', 'needs_fix'].includes(run.status)) {
      if (tags.includes(tagName)) {
        const oid = await ws.resolve(tagName);
        const log = await ws.log(oid, 1);
        if (log[0]?.commit.message.includes(`[run:${run.id}]`)) {
          await patchRun(run.id, { status: 'delivered', deliveredSha: oid, endedAt: Date.now() });
          notes.push(`run ${run.id}：tag ${tagName} 已存在但状态未写入，已标记为已交付`);
          continue;
        }
      }
      if (branches.includes(run.branch)) {
        const head = await ws.resolve(run.branch);
        const log = await ws.log(head, 1);
        if (head !== run.headSha && log[0]?.commit.message.includes(`[run:${run.id}]`) && !log[0].commit.message.startsWith('chore')) {
          await patchRun(run.id, { headSha: head, fixInProgress: false, stage: 'verify' });
          notes.push(`run ${run.id}：Git 提交 ${short(head)} 成功但运行状态未写入，已按提交对齐，可从验收继续`);
        }
      } else if (run.headSha) {
        await patchRun(run.id, { status: 'orphan', error: '候选分支不存在' });
        notes.push(`run ${run.id}：候选分支缺失，标记为孤立`);
        continue;
      }
      await patchRun(run.id, { status: 'interrupted', error: '页面刷新或关闭导致运行中断，可从检查点继续' });
      notes.push(`run ${run.id}：运行被中断（阶段 ${run.stage}），可继续或查看失败产物`);
    }
    if (run.status === 'delivered' && !tags.includes(tagName)) notes.push(`run ${run.id}：记录为已交付但缺少 tag ${tagName}`);
  }
  const project = await db.projects.get(projectId);
  if (project && (await ws.hasCommits())) {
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

export async function previewCommit(projectId: string, sha: string, label: string) {
  if (isWorkspaceBusy()) return;
  const ws = new GitWorkspace(projectId);
  const files = await ws.readTree(sha);
  if (isWorkspaceBusy() || useUI.getState().projectId !== projectId) return;
  bridge.expect(null);
  useUI.getState().showPreview({ tag: { runId: 'view', sha, sessionId: uid('s') }, files, label, source: 'view' });
  useUI.getState().setRightTab('preview');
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
