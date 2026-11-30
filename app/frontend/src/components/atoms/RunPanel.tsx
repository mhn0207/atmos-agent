import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Check, ChevronRight, FileCode2, Folder, Play, RotateCcw, Square, X } from 'lucide-react';
import { db, STAGE_LABEL, STATUS_LABEL, type AcceptanceRecord, type Run, type Stage } from '@/lib/db';
import { estimateCost } from '@/lib/llm';
import { describeModel } from '@/lib/orchestrator';
import {
  MAX_FIX_ROUNDS, cancelRun, confirmManual, isRunActive, isWorkspaceBusy, latestRecords, previewCommit, resumeRun, short,
} from '@/lib/orchestrator';
import { useUI } from '@/lib/store';
import { EXECUTING } from '@/lib/run-state';

const STAGES: Stage[] = ['acceptance', 'architect', 'engineer', 'verify', 'deliver'];
const EDIT_STAGES: Stage[] = ['engineer', 'verify', 'deliver'];

export const statusColor = (s: string) =>
  s === 'delivered' || s === 'pass' ? 'text-primary' : s === 'failed' || s === 'fail' || s === 'orphan' ? 'text-destructive' : s === 'needs_fix' || s === 'interrupted' || s === 'awaiting_confirmation' ? 'text-warning' : 'text-muted-foreground';

export function useRunStats(runId?: string) {
  return useLiveQuery(async () => {
    if (!runId) return null;
    const calls = await db.calls.where('runId').equals(runId).toArray();
    const ok = calls.filter((c) => c.ok && c.provider !== 'replay');
    const tokens = ok.reduce((s, c) => s + (c.usage?.total_tokens || 0), 0);
    const missing = ok.filter((c) => !c.usage).length;
    let cost: number | null = 0;
    for (const c of ok) {
      const v = estimateCost(c.model, c.usage);
      if (v === null) { cost = null; break; }
      cost += v;
    }
    const ttfts = ok.map((c) => c.ttftMs).filter((x): x is number => x != null);
    const byStage: Record<string, { calls: number; tokens: number; ms: number }> = {};
    for (const c of calls) {
      const b = (byStage[c.stage] ||= { calls: 0, tokens: 0, ms: 0 });
      b.calls++; b.tokens += c.usage?.total_tokens || 0; b.ms += c.durationMs;
    }
    const models = [...new Set(ok.map(describeModel))];
    return { calls, models, tokens, missing, cost: ok.length ? cost : null, replay: calls.some((c) => c.provider === 'replay'), avgTtft: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null, byStage, modelMs: calls.reduce((s, c) => s + c.durationMs, 0) };
  }, [runId]);
}

function RunCard({ run }: { run: Run }) {
  const stats = useRunStats(run.id);
  const writable = useUI((s) => s.writable);
  const busy = useUI(isWorkspaceBusy);
  const active = isRunActive(run.id);
  const [now, setNow] = useState(Date.now());
  const ticking = !run.endedAt && run.wallMs == null;
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  const wall = run.wallMs ?? (run.endedAt ? run.endedAt - run.startedAt : now - run.startedAt);
  const codeEdit = run.source === 'code-edit';
  const visualEdit = run.source === 'visual-edit';
  const stages = run.source ? EDIT_STAGES : STAGES;
  const stageIdx = stages.indexOf(run.stage === 'fix' ? 'verify' : run.stage);
  const done = run.status === 'delivered';

  return (
    <div className="border-b p-3" data-testid="run-card">
      <div className="flex items-center gap-2">
        <span className="font-code text-[12px] font-semibold">v{run.version}</span>
        <span className={`text-[12px] font-semibold ${statusColor(run.status)}`}>● {STATUS_LABEL[run.status]}</span>
        {codeEdit && <span className="text-[11px] text-muted-foreground">手动修改</span>}
        {visualEdit && <span className="text-[11px] text-muted-foreground">圈选修改</span>}
        <span className="ml-auto font-code text-[11px] text-muted-foreground">{run.id}</span>
      </div>
      <div className="mt-2 flex items-center gap-1">
        {stages.map((s, i) => {
          const state = done || i < stageIdx ? 'done' : i === stageIdx ? 'cur' : 'todo';
          return (
            <div key={s} className="flex flex-1 flex-col items-center gap-1">
              <div className={`h-1 w-full rounded-full ${state === 'done' ? 'bg-primary' : state === 'cur' ? (run.status === 'failed' ? 'bg-destructive' : 'bg-warning') : 'bg-accent'}`} style={state === 'cur' && run.status !== 'failed' ? { background: 'hsl(var(--warning))' } : undefined} />
              <span className={`text-[10.5px] ${state === 'todo' ? 'text-muted-foreground/60' : 'text-muted-foreground'}`}>{codeEdit && s === 'engineer' ? '代码提交' : STAGE_LABEL[s]}</span>
            </div>
          );
        })}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11.5px]">
        <span className="text-muted-foreground">修复轮次</span>
        <span className={run.fixRound ? 'text-warning' : ''}>{run.source ? '手动处理' : `${run.fixRound}/${MAX_FIX_ROUNDS}${run.stage === 'fix' && run.status !== 'failed' ? ' · 修复中' : ''}`}</span>
        <span className="text-muted-foreground">Token</span>
        <span>{codeEdit ? '0（手动修改）' : stats?.replay && !stats.tokens ? '录制回放（无调用）' : stats?.tokens ? `${stats.tokens.toLocaleString()}${stats.missing ? `（${stats.missing} 次未返回，未知）` : ''}` : '未知'}</span>
        <span className="text-muted-foreground">模型</span>
        <span className="font-code break-all" data-testid="run-models">{stats?.models.length ? stats.models.join('；') : stats?.replay ? '录制回放' : '未知'}</span>
        <span className="text-muted-foreground">成本</span>
        <span>{stats?.cost == null ? '未知（无已确认费率）' : `$${stats.cost.toFixed(4)}`}</span>
        <span className="text-muted-foreground">耗时</span>
        <span>{(wall / 1000).toFixed(1)}s · 模型 {((stats?.modelMs || 0) / 1000).toFixed(1)}s · TTFT {stats?.avgTtft != null ? `${stats.avgTtft}ms` : '未知'}</span>
        <span className="text-muted-foreground">分支</span>
        <span className="font-code truncate" title={run.failedBranch || run.branch}>{run.failedBranch || (done ? 'main' : run.branch)}</span>
        <span className="text-muted-foreground">commit</span>
        <span className="font-code text-info">{short(run.deliveredSha || run.headSha)}</span>
        <span className="text-muted-foreground">需求修订</span>
        <span data-testid="run-revision">{run.planRevision}</span>
      </div>
      {run.error && run.status !== 'delivered' && <p className="mt-2 rounded-md bg-destructive/10 px-2 py-1 text-[11.5px] text-destructive">{run.error}</p>}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {active && EXECUTING.includes(run.status) && (
          <button disabled={!writable} data-testid="cancel-run" className="inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] hover:bg-accent" onClick={() => cancelRun(run.id)}><Square size={12} />取消</button>
        )}
        {!active && ['interrupted', 'running', 'awaiting_preview', 'needs_fix'].includes(run.status) && (
          <>
            <button disabled={!writable} className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary px-2 text-[11.5px] font-semibold text-primary-foreground disabled:opacity-40" onClick={() => resumeRun(run.id)}><Play size={12} />从检查点继续</button>
            <button disabled={!writable} className="inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] hover:bg-accent disabled:opacity-40" onClick={() => cancelRun(run.id)}><X size={12} />放弃本次</button>
          </>
        )}
        {run.status === 'awaiting_confirmation' && (
          <button disabled={!writable || busy} className="inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] hover:bg-accent disabled:opacity-40" onClick={() => cancelRun(run.id)}><X size={12} />放弃本次</button>
        )}
        {!busy && (run.failedBranch || (run.headSha && run.status !== 'delivered')) && (
          <button className="inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] hover:bg-accent" onClick={() => previewCommit(run.projectId, run.headSha!, `${run.failedBranch || run.branch} @ ${short(run.headSha)}（失败产物，只读）`)}><RotateCcw size={12} />预览候选/失败产物</button>
        )}
      </div>
      {run.checkpoints.length > 0 && (
        <div className="mt-2 text-[11px] text-muted-foreground">最后检查点：{run.checkpoints.at(-1)!.note}</div>
      )}
    </div>
  );
}

function RecordRow({ r, run }: { r: AcceptanceRecord; run: Run }) {
  const [open, setOpen] = useState(r.verdict === 'fail');
  const writable = useUI((s) => s.writable);
  const awaiting = run.status === 'awaiting_confirmation' && run.stage === 'verify'
    && run.lastVerifiedSha === r.commitSha && run.lastVerifiedRevision === r.planRevision
    && run.planRevision === r.planRevision && (run.verificationEpoch ?? 0) === (r.verificationEpoch ?? 0)
    && r.method === 'manual' && r.verdict === 'unverified';
  const badge = r.verdict === 'pass' ? 'bg-primary/15 text-primary' : r.verdict === 'fail' ? 'bg-destructive/15 text-destructive' : 'bg-accent text-muted-foreground';
  return (
    <div className="border-b px-3 py-1.5" data-testid="acceptance-record">
      <button className="flex w-full items-start gap-1.5 text-left" onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className={`mt-0.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className={`shrink-0 rounded-md px-1.5 text-[10.5px] font-semibold ${badge}`}>{r.verdict === 'pass' ? '通过' : r.verdict === 'fail' ? '失败' : '未验证'}</span>
        <span className="min-w-0 flex-1 text-[12px]">
          <span className="font-code text-muted-foreground">{r.criterionId}</span> {r.title}
          {r.regression && <span className="ml-1 rounded border px-1 text-[10px] text-muted-foreground">回归</span>}
          {!r.required && <span className="ml-1 text-[10px] text-muted-foreground">可选</span>}
        </span>
      </button>
      {open && (
        <div className="ml-5 mt-1 space-y-0.5 text-[11px]">
          <div><span className="text-muted-foreground">验证方式：</span>{r.method}</div>
          <div className="break-all"><span className="text-muted-foreground">动作：</span><span className="font-code">{r.action}</span></div>
          <div className="whitespace-pre-wrap break-all"><span className="text-muted-foreground">观察：</span>{r.observed}</div>
          <div><span className="text-muted-foreground">commit：</span><span className="font-code text-info">{short(r.commitSha)}</span> · 第 {r.round} 轮</div>
          {awaiting && (
            <div className="flex gap-1.5 pt-1">
              <button disabled={!writable} className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary px-2 font-semibold text-primary-foreground" onClick={() => confirmManual(run.id, r.id, true, '用户在预览中确认通过')}><Check size={12} />确认通过</button>
              <button disabled={!writable} className="inline-flex h-7 items-center gap-1 rounded-lg border px-2" onClick={() => { const n = window.prompt(run.source ? '说明不通过的原因' : '说明不通过的原因（会交给工程师修复）'); if (n !== null) confirmManual(run.id, r.id, false, n); }}><X size={12} />不通过</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Acceptance({ run }: { run: Run }) {
  const records = useLiveQuery(() => db.records.where('runId').equals(run.id).toArray(), [run.id]) || [];
  const roundKey = (r: AcceptanceRecord) => [r.commitSha, r.planRevision ?? '', r.verificationEpoch ?? 0].join(':');
  const rounds = [...new Map([...records].sort((a, b) => a.at - b.at).map((r) => [roundKey(r), r]))];
  const [sel, setSel] = useState<string | null>(null);
  const round = rounds.find(([k]) => k === sel) ?? rounds.at(-1);
  const shown = latestRecords(records.filter((r) => roundKey(r) === round?.[0]));
  const historical = round && round[1].planRevision !== undefined
    && (round[1].commitSha !== run.lastVerifiedSha || round[1].planRevision !== run.lastVerifiedRevision
      || (round[1].verificationEpoch ?? 0) !== (run.verificationEpoch ?? 0));
  const pass = shown.filter((r) => r.verdict === 'pass').length;
  const pending = run.criteria && !records.length;
  return (
    <div>
      <div className="panel-title">
        <span>{historical ? '历史验收' : '验收记录'} {shown.length ? `${pass}/${shown.length}` : ''}</span>
        {rounds.length > 1 && (
          <select className="rounded border bg-background px-1 text-[11px] normal-case" value={round?.[0]} onChange={(e) => setSel(e.target.value)} aria-label="选择验收轮次">
            {rounds.map(([k, r]) => <option key={k} value={k}>修订 {r.planRevision ?? '—'} · 第 {r.round} 轮 · {short(r.commitSha)}</option>)}
          </select>
        )}
      </div>
      {pending && (
        <div className="px-3 py-2 text-[11.5px] text-muted-foreground">
          {run.criteria!.map((c) => <div key={c.id}><span className="font-code">{c.id}</span> {c.title} <span className="text-muted-foreground/70">· {c.method}{c.regression ? ' · 回归' : ''}</span></div>)}
        </div>
      )}
      {shown.map((r) => <RecordRow key={r.id} r={r} run={run} />)}
      {!run.criteria && <p className="px-3 py-2 text-[11.5px] text-muted-foreground">等待产品 Agent 生成验收标准…</p>}
    </div>
  );
}

function FileTree() {
  const files = useUI((s) => s.viewFiles);
  const label = useUI((s) => s.viewLabel);
  const selected = useUI((s) => s.selectedFile);
  const paths = Object.keys(files).filter((p) => !p.startsWith('/.atoms/')).sort();
  const meta = Object.keys(files).filter((p) => p.startsWith('/.atoms/')).sort();
  const open = (p: string) => { useUI.getState().selectFile(p); useUI.getState().setRightTab('code'); };
  const Row = ({ p }: { p: string }) => {
    const depth = p.split('/').length - 2;
    return (
      <button data-testid="file-tree-item" onClick={() => open(p)} className={`flex w-full items-center gap-1.5 py-0.5 pr-2 text-left font-code text-[11.5px] hover:bg-accent ${selected === p ? 'bg-accent text-primary' : ''}`} style={{ paddingLeft: 12 + depth * 10 }}>
        <FileCode2 size={12} className="shrink-0 text-muted-foreground" />
        <span className="truncate">{p.split('/').pop()}</span>
        <span className="ml-auto truncate text-[10px] text-muted-foreground/60">{p.split('/').slice(1, -1).join('/')}</span>
      </button>
    );
  };
  return (
    <div>
      <div className="panel-title"><span>文件树</span><span className="font-code normal-case tracking-normal">{paths.length} 个文件</span></div>
      {label && <div className="truncate px-3 py-1 font-code text-[10.5px] text-muted-foreground">{label}</div>}
      {paths.length === 0 && <p className="px-3 py-2 text-[11.5px] text-muted-foreground">暂无文件</p>}
      {paths.map((p) => <Row key={p} p={p} />)}
      {meta.length > 0 && (
        <>
          <div className="mt-1 flex items-center gap-1 px-3 py-0.5 text-[10.5px] text-muted-foreground"><Folder size={11} />.atoms（方案 / 验收 / 架构 / 报告）</div>
          {meta.map((p) => <Row key={p} p={p} />)}
        </>
      )}
    </div>
  );
}

export default function RunPanel({ projectId }: { projectId: string }) {
  const runs = useLiveQuery(() => db.runs.where('projectId').equals(projectId).sortBy('startedAt'), [projectId]) || [];
  const [sel, setSel] = useState<string | null>(null);
  const run = runs.find((r) => r.id === sel) || runs.at(-1);
  return (
    <div className="scroll-thin h-full overflow-y-auto">
      <div className="panel-title">
        <span>运行</span>
        {runs.length > 1 && (
          <select aria-label="选择运行" className="rounded border bg-background px-1 text-[11px] normal-case" value={run?.id} onChange={(e) => setSel(e.target.value)}>
            {[...runs].reverse().map((r) => <option key={r.id} value={r.id}>v{r.version} · {STATUS_LABEL[r.status]} · {r.id}</option>)}
          </select>
        )}
      </div>
      {run ? (
        <>
          <RunCard run={run} />
          <Acceptance run={run} />
        </>
      ) : (
        <p className="p-3 text-[12px] text-muted-foreground">确认方案卡后，这里会显示阶段进度、修复轮次和逐条验收记录。</p>
      )}
      <FileTree />
    </div>
  );
}
