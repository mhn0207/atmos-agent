import { useState } from 'react';
import { Pencil, Play, Save, X } from 'lucide-react';
import type { PlanSpec } from '@/lib/agents';
import type { Draft } from '@/lib/db';
import { confirmDraft, saveDraftEdit } from '@/lib/orchestrator';

const LIST_FIELDS: { key: keyof PlanSpec; label: string }[] = [
  { key: 'flows', label: '用户流程' },
  { key: 'scope', label: '首版范围' },
  { key: 'outOfScope', label: '首版不做' },
  { key: 'dependencies', label: '关键依赖' },
  { key: 'pendingVerification', label: '待验证项' },
];

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mt-2.5">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-[12.5px]">{children}</div>
    </div>
  );
}

export default function PlanCard({ draft, writable }: { draft: Draft; writable: boolean }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const p = draft.plan;
  const confirmed = draft.status === 'confirmed';

  const startEdit = () => {
    const f: Record<string, string> = { title: p.title, goal: p.goal, users: p.users, techSummary: p.techSummary, acceptanceApproach: p.acceptanceApproach };
    LIST_FIELDS.forEach(({ key }) => (f[key] = ((p[key] as string[]) || []).join('\n')));
    f.roadmap = p.roadmap.map((r) => `${r.version}: ${r.goal}`).join('\n');
    setForm(f);
    setEditing(true);
  };
  const save = async () => {
    const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
    const next: PlanSpec = {
      ...p,
      title: form.title.trim() || p.title,
      goal: form.goal.trim(),
      users: form.users.trim(),
      techSummary: form.techSummary.trim(),
      acceptanceApproach: form.acceptanceApproach.trim(),
      flows: lines(form.flows),
      scope: lines(form.scope),
      outOfScope: lines(form.outOfScope),
      dependencies: lines(form.dependencies),
      pendingVerification: lines(form.pendingVerification),
      roadmap: lines(form.roadmap).map((l) => {
        const [v, ...rest] = l.split(':');
        return { version: v.trim(), goal: rest.join(':').trim() || v.trim() };
      }),
    };
    if (!next.scope.length) return;
    await saveDraftEdit(draft.projectId, next);
    setEditing(false);
  };

  const field = (key: string, rows = 2) => (
    <textarea
      className="mt-0.5 w-full resize-y rounded-md border bg-background px-2 py-1 text-[12.5px] focus:border-primary focus:outline-none"
      rows={rows}
      value={form[key] || ''}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
    />
  );

  return (
    <div className="rounded-[10px] border bg-card p-3" data-testid="plan-card">
      <div className="flex items-center gap-2">
        <span className="rounded-md bg-primary/15 px-1.5 py-0.5 text-[11px] font-semibold text-primary">方案卡 · 修订 {draft.revision}</span>
        {draft.replay && <span className="text-[11px] text-muted-foreground">固定回放</span>}
        {draft.kind === 'incremental' && <span className="rounded-md border px-1.5 py-0.5 text-[11px] text-muted-foreground">增量 · 基于 v{draft.baseVersion}</span>}
        {draft.editedByUser && <span className="text-[11px] text-warning">已手动编辑</span>}
        {confirmed && <span className="ml-auto text-[11px] text-primary">已确认</span>}
      </div>
      {editing ? (
        <div className="mt-2 space-y-1.5">
          <Section label="应用名">{field('title', 1)}</Section>
          <Section label="产品目标">{field('goal')}</Section>
          <Section label="目标用户">{field('users', 1)}</Section>
          {LIST_FIELDS.map(({ key, label }) => <Section key={key} label={`${label}（每行一条）`}>{field(key, 3)}</Section>)}
          <Section label="技术方案摘要">{field('techSummary')}</Section>
          <Section label="路线图（每行 版本: 目标）">{field('roadmap', 2)}</Section>
          <Section label="验收方式">{field('acceptanceApproach')}</Section>
          <div className="flex justify-end gap-2 pt-2">
            <button className="inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[12px] hover:bg-accent" onClick={() => setEditing(false)}><X size={13} />取消</button>
            <button className="inline-flex h-8 items-center gap-1 rounded-lg bg-primary px-3 text-[12px] font-semibold text-primary-foreground" onClick={save}><Save size={13} />保存为新修订</button>
          </div>
        </div>
      ) : (
        <>
          <h3 className="mt-2 text-[15px] font-semibold">{p.title}</h3>
          <Section label="产品目标">{p.goal}{p.users && <span className="text-muted-foreground"> · {p.users}</span>}</Section>
          {p.flows.length > 0 && <Section label="用户流程">{p.flows.join(' → ')}</Section>}
          <Section label="首版范围">
            <ul className="list-disc space-y-0.5 pl-4">{p.scope.map((s, i) => <li key={i}>{s}</li>)}</ul>
          </Section>
          {p.outOfScope.length > 0 && <Section label="首版不做"><span className="text-muted-foreground">{p.outOfScope.join('；')}</span></Section>}
          {p.techSummary && <Section label="技术方案摘要">{p.techSummary}</Section>}
          {p.dependencies.length > 0 && (
            <Section label="关键依赖">
              <div className="flex flex-wrap gap-1">{p.dependencies.map((d) => <span key={d} className="font-code rounded-md bg-accent px-1.5 text-[11px]">{d}</span>)}</div>
            </Section>
          )}
          {p.pendingVerification.length > 0 && <Section label="待验证项"><span className="text-warning">{p.pendingVerification.join('；')}</span></Section>}
          {p.decisions.length > 0 && (
            <Section label="产品决策">
              {p.decisions.map((d, i) => <div key={i}>{d.question} <b>{d.choice}</b>{d.impact && <span className="text-muted-foreground"> — {d.impact}</span>}</div>)}
            </Section>
          )}
          {p.autoDefaults.length > 0 && <Section label="自动采用的默认值"><span className="text-muted-foreground">{p.autoDefaults.join('；')}</span></Section>}
          {p.roadmap.length > 0 && <Section label="后续路线图">{p.roadmap.map((r) => `${r.version}：${r.goal}`).join('；')}</Section>}
          {p.acceptanceApproach && <Section label="验收方式">{p.acceptanceApproach}</Section>}
          {!confirmed && (
            <div className="mt-3 flex justify-end gap-2">
              {!draft.replay && <button disabled={!writable} className="inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[12px] hover:bg-accent disabled:opacity-40" onClick={startEdit}><Pencil size={13} />编辑</button>}
              <button disabled={!writable} data-testid="confirm-plan" className="inline-flex h-8 items-center gap-1 rounded-lg bg-primary px-3 text-[12px] font-semibold text-primary-foreground disabled:opacity-40" onClick={() => confirmDraft(draft.projectId)}><Play size={13} />确认并生成</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
