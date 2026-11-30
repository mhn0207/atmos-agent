import Dexie, { type Table } from 'dexie';
import type { LlmSettings, Usage } from './llm';
import type { FileMap } from './gitws';
import type { ArchSpec, Criterion, PlanSpec } from './agents';

export type RunStatus = 'running' | 'awaiting_confirmation' | 'awaiting_preview' | 'needs_fix' | 'delivering' | 'stopping' | 'delivered' | 'failed' | 'cancelled' | 'interrupted' | 'orphan';
export type Stage = 'acceptance' | 'architect' | 'engineer' | 'verify' | 'fix' | 'deliver';

export const STATUS_LABEL: Record<RunStatus, string> = {
  running: '运行中',
  awaiting_confirmation: '等待确认',
  awaiting_preview: '等待预览',
  needs_fix: '待修复',
  delivering: '正在交付',
  stopping: '正在停止',
  delivered: '已交付',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  orphan: '孤立',
};
export const STAGE_LABEL: Record<Stage, string> = {
  acceptance: '验收标准',
  architect: '架构设计',
  engineer: '代码生成',
  verify: '预览验收',
  fix: '自愈修复',
  deliver: '交付',
};

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  currentVersion: number; // 0 = 暂无可用版本
  mode: 'ideation' | 'fast';
  example?: string;
  guidedReplay?: boolean;
  mainNote?: string;
  scopedPreviewStorage?: boolean;
}

export interface ChatOption { label: string; impact?: string }
export type SupplementStatus = 'queued' | 'applying' | 'applied' | 'withdrawn' | 'returned';
export interface ChatMessage {
  id: string;
  projectId: string;
  role: 'user' | 'agent' | 'system';
  agent?: 'product' | 'architect' | 'engineer' | 'tester' | 'orchestrator';
  content: string;
  kind?: 'text' | 'plan' | 'change_request' | 'summary' | 'error';
  options?: ChatOption[];
  raw?: string;
  runId?: string;
  revision?: number;
  supplementStatus?: SupplementStatus;
  supplementCriterionIds?: string[];
  supplementMessageId?: string;
  createdAt: number;
}

export interface ChatDraft { projectId: string; id: string; text: string; returned?: { id: string; text: string }[] }

export interface Draft {
  projectId: string;
  revision: number;
  plan: PlanSpec;
  status: 'draft' | 'confirmed';
  kind: 'initial' | 'incremental';
  runGoal: string;
  baseVersion: number;
  editedByUser: boolean;
  replay?: string;
  updatedAt: number;
}

export interface CallRecord {
  id: string;
  runId: string;
  projectId: string;
  stage: string;
  agent: string;
  model: string;
  provider: 'builtin' | 'custom' | 'replay';
  upstreamModel?: string | null;
  /** 实际服务的提供方（relay / platform / custom），旧记录可能缺失 */
  servedBy?: string | null;
  requestId: string;
  usage: Usage | null;
  usageSource: 'api' | 'unknown';
  ttftMs: number | null;
  durationMs: number;
  ok: boolean;
  error?: string;
  createdAt: number;
}

export interface Checkpoint { stage: Stage; at: number; note: string }

export interface ChangeRequest { reason: string; impact: string; options: string[] }
export interface SupplementProposal {
  messageIds: string[];
  criteria: Criterion[];
  criterionIds?: string[];
}

export interface Run {
  id: string;
  projectId: string;
  version: number;
  kind: 'initial' | 'incremental';
  baseSha: string | null;
  baseVersion: number;
  branch: string;
  status: RunStatus;
  stage: Stage;
  plan: PlanSpec;
  planRevision: number;
  goal: string;
  fixRound: number; // 已使用的修复轮次 0..3
  criteria?: Criterion[];
  arch?: ArchSpec;
  changeRequest?: ChangeRequest | null;
  changeRequestMessageId?: string;
  supplementProposal?: SupplementProposal;
  checkpoints: Checkpoint[];
  candidateSha?: string;
  headSha?: string;
  deliveredSha?: string;
  failedBranch?: string;
  previewSessionId?: string;
  replay?: string;
  source?: 'code-edit' | 'visual-edit';
  replayPaused?: boolean;
  codeEdits?: FileMap;
  selectionId?: string;
  lastVerifiedSha?: string;
  lastVerifiedRevision?: number;
  verificationEpoch?: number;
  /** 断言整轮超时（iframe 无响应）的重试次数，不消耗修复预算 */
  verifyRetries?: number;
  generationRevision?: number;
  lastEvidence?: string;
  fixInProgress?: boolean;
  reportSha?: string;
  wallMs?: number;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export type Verdict = 'pass' | 'fail' | 'unverified';
export interface AcceptanceRecord {
  id: string;
  runId: string;
  projectId: string;
  commitSha: string;
  planRevision?: number;
  verificationEpoch?: number;
  round: number;
  criterionId: string;
  title: string;
  method: 'build' | 'runtime' | 'auto_dom' | 'manual';
  required: boolean;
  regression: boolean;
  action: string;
  observed: string;
  verdict: Verdict;
  at: number;
}

export interface RunEvent {
  id: string;
  projectId: string;
  runId: string;
  at: number;
  type: 'stage' | 'call' | 'retry' | 'commit' | 'verify' | 'fix' | 'stale' | 'info' | 'error' | 'deliver';
  agent?: string;
  text: string;
}

export interface Setting { key: string; value: any }

class AtomsDB extends Dexie {
  projects!: Table<Project, string>;
  messages!: Table<ChatMessage, string>;
  drafts!: Table<Draft, string>;
  chatDrafts!: Table<ChatDraft, string>;
  runs!: Table<Run, string>;
  calls!: Table<CallRecord, string>;
  records!: Table<AcceptanceRecord, string>;
  events!: Table<RunEvent, string>;
  settings!: Table<Setting, string>;
  constructor() {
    super('atoms-demo');
    this.version(1).stores({
      projects: 'id, updatedAt',
      messages: 'id, projectId, createdAt',
      drafts: 'projectId',
      runs: 'id, projectId, startedAt, status',
      calls: 'id, runId, projectId',
      records: 'id, runId, projectId, commitSha',
      events: 'id, projectId, runId, at',
      settings: 'key',
    });
    this.version(2).stores({ chatDrafts: 'projectId', messages: 'id, projectId, createdAt, runId' });
  }
}

export const db = new AtomsDB();

export const uid = (p = '') => p + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 7);

export const DEFAULT_SETTINGS: LlmSettings = {
  provider: 'builtin',
  builtinModel: 'claude-opus-4.6',
  custom: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-chat' },
};

export async function getLlmSettings(): Promise<LlmSettings> {
  const s = await db.settings.get('llm');
  return { ...DEFAULT_SETTINGS, ...(s?.value || {}), custom: { ...DEFAULT_SETTINGS.custom, ...(s?.value?.custom || {}) } };
}
export async function saveLlmSettings(v: LlmSettings) {
  await db.settings.put({ key: 'llm', value: v });
}

export async function addMessage(m: Omit<ChatMessage, 'id' | 'createdAt'>) {
  const msg: ChatMessage = { ...m, id: uid('m_'), createdAt: Date.now() };
  await db.messages.add(msg);
  await db.projects.update(m.projectId, { updatedAt: Date.now() });
  return msg;
}

export async function addEvent(e: Omit<RunEvent, 'id' | 'at'>) {
  await db.events.add({ ...e, id: uid('e_'), at: Date.now() });
}
