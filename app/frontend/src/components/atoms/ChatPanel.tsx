import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ArrowUp, GitBranchPlus } from 'lucide-react';
import { db, STATUS_LABEL } from '@/lib/db';
import { EXAMPLES, SAMPLE_PROMPTS } from '@/lib/examples';
import { isRunActive, isWorkspaceBusy, resolveChangeRequest, sendIdeation, startExampleFollowUp } from '@/lib/orchestrator';
import { useUI } from '@/lib/store';
import PlanCard from './PlanCard';
import { AgentAvatar } from './AgentAvatar';

export default function ChatPanel({ projectId }: { projectId: string }) {
  const writable = useUI((s) => s.writable);
  const ideating = useUI((s) => s.ideating);
  const ideationText = useUI((s) => s.ideationText);
  const workspaceBusy = useUI(isWorkspaceBusy);
  const messages = useLiveQuery(() => db.messages.where('projectId').equals(projectId).sortBy('createdAt'), [projectId]) || [];
  const draft = useLiveQuery(() => db.drafts.get(projectId), [projectId]);
  const project = useLiveQuery(() => db.projects.get(projectId), [projectId]);
  const lastRun = useLiveQuery(async () => (await db.runs.where('projectId').equals(projectId).sortBy('startedAt')).at(-1), [projectId]);
  const [text, setText] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages.length, ideating]);

  const runBusy = !!lastRun && ['running', 'awaiting_preview', 'needs_fix'].includes(lastRun.status) && isRunActive(lastRun.id);
  const canSend = writable && !ideating && !runBusy;
  const send = async (t: string) => {
    const v = t.trim();
    if (!v || !canSend) return;
    setText('');
    await sendIdeation(projectId, v);
  };
  const example = EXAMPLES.find((e) => e.id === project?.example);
  const showFollowUps = project?.currentVersion === 1 && !project.mainNote && draft?.status === 'confirmed'
    && (lastRun?.status === 'delivered' || lastRun?.status === 'failed' || lastRun?.status === 'cancelled');

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="scroll-thin min-h-0 flex-1 space-y-3 overflow-y-auto p-3" data-testid="chat-list">
        {messages.length === 0 && (
          <div className="rounded-[10px] border border-dashed p-4 text-muted-foreground">
            <p className="font-semibold text-foreground">和产品 Agent 聊聊你想做的应用</p>
            <p className="mt-1">它会先判断平台能否交付，再给出可编辑的方案卡。试试：</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {SAMPLE_PROMPTS.map((s) => (
                <button key={s.title} disabled={!canSend} className="rounded-md border px-2 py-1 text-[12px] hover:border-primary hover:text-foreground" onClick={() => send(s.text)}>{s.title}</button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) => {
          if (m.kind === 'plan') {
            if (draft && m.revision === draft.revision) return <PlanCard key={m.id} draft={draft} writable={writable && !runBusy} />;
            return <div key={m.id} className="text-[11.5px] text-muted-foreground">— {m.content}（已被修订 {draft?.revision} 取代）—</div>;
          }
          if (m.role === 'user') {
            return (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-[10px] bg-accent px-3 py-2">{m.content}</div>
              </div>
            );
          }
          if (m.role === 'system') {
            return (
              <div key={m.id} className={`whitespace-pre-wrap rounded-lg border px-3 py-2 text-[12px] ${m.kind === 'error' ? 'border-destructive/40 text-destructive' : 'text-muted-foreground'}`}>{m.content}</div>
            );
          }
          return (
            <div key={m.id} className="flex gap-2">
              <AgentAvatar agent={m.agent || 'product'} />
              <div className="min-w-0 flex-1">
                <div className={`whitespace-pre-wrap rounded-[10px] border px-3 py-2 ${m.kind === 'summary' ? 'border-primary/50 bg-primary/5' : m.kind === 'error' ? 'border-destructive/50' : m.kind === 'change_request' ? 'border-warning/40' : 'bg-card'}`}>{m.content}</div>
                {m.options && m.options.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {m.options.map((o) => (
                      <button
                        key={o.label}
                        disabled={!canSend}
                        title={o.impact}
                        className="rounded-lg border px-2.5 py-1 text-left text-[12px] hover:border-primary disabled:opacity-40"
                        onClick={() => (m.kind === 'change_request' && m.runId ? resolveChangeRequest(m.runId, o.label) : send(o.label))}
                      >
                        <div className="font-semibold">{o.label}</div>
                        {o.impact && <div className="text-[11px] text-muted-foreground">{o.impact}</div>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {ideating && (
          <div className="flex gap-2">
            <AgentAvatar agent="product" />
            <div className="rounded-[10px] border bg-card px-3 py-2 text-muted-foreground">
              <span className="pulse-dot mr-2" />产品 Agent 正在构思…（已接收 {ideationText.length} 字符结构化输出）
            </div>
          </div>
        )}
        {showFollowUps && example?.followUps?.map((followUp) => (
          <button key={followUp.replay} className="flex w-full items-center gap-2 rounded-[10px] border border-dashed p-3 text-left hover:bg-accent disabled:opacity-50"
            onClick={() => void startExampleFollowUp(projectId, followUp.replay)} disabled={!writable || ideating || workspaceBusy}>
            <GitBranchPlus size={16} className="shrink-0 text-primary" />
            <div><div className="font-semibold">{followUp.label}</div><div className="text-[11.5px] text-muted-foreground">{followUp.desc}</div></div>
          </button>
        ))}
        <div ref={endRef} />
      </div>
      <div className="border-t p-3">
        {lastRun && runBusy && <div className="mb-2 text-[11.5px] text-muted-foreground">run {lastRun.id} {STATUS_LABEL[lastRun.status]}，完成后可继续对话迭代。</div>}
        <div className="flex items-end gap-2 rounded-[10px] border bg-card p-2 focus-within:border-primary">
          <textarea
            data-testid="chat-input"
            className="max-h-40 min-h-[40px] flex-1 resize-none bg-transparent px-1 text-[13px] outline-none placeholder:text-muted-foreground"
            placeholder={project?.currentVersion ? `基于 v${project.currentVersion} 描述新功能…` : '描述你想做的应用…'}
            value={text}
            disabled={!canSend}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(text); } }}
          />
          <button aria-label="发送" data-testid="chat-send" disabled={!canSend || !text.trim()} className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground disabled:opacity-30" onClick={() => send(text)}>
            <ArrowUp size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
