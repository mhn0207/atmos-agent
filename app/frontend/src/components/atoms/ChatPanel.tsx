import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ArrowUp, GitBranchPlus } from 'lucide-react';
import { toast } from 'sonner';
import { db, STATUS_LABEL, uid, type ChatDraft } from '@/lib/db';
import { EXAMPLES, SAMPLE_PROMPTS, TODO_DEFAULT_ACTIVE } from '@/lib/examples';
import { cancelRun, continueGuidedReplay, isWorkspaceBusy, resolveChangeRequest, sendIdeation, startExampleFollowUp, submitSupplement } from '@/lib/orchestrator';
import { OPEN_RUN, acceptsSupplement, chatDraftText, editChatDraft, withdrawSupplement } from '@/lib/run-state';
import { useUI } from '@/lib/store';
import PlanCard from './PlanCard';
import { AgentAvatar } from './AgentAvatar';
import SupplementOutcome from './SupplementOutcome';

export default function ChatPanel({ projectId }: { projectId: string }) {
  const writable = useUI((s) => s.writable);
  const ideating = useUI((s) => s.ideating);
  const ideationText = useUI((s) => s.ideationText);
  const workspaceBusy = useUI(isWorkspaceBusy);
  const messages = useLiveQuery(() => db.messages.where('projectId').equals(projectId).sortBy('createdAt'), [projectId]) || [];
  const draft = useLiveQuery(() => db.drafts.get(projectId), [projectId]);
  const project = useLiveQuery(() => db.projects.get(projectId), [projectId]);
  const runs = useLiveQuery(() => db.runs.where('projectId').equals(projectId).sortBy('startedAt'), [projectId]) ?? [];
  const lastRun = runs.at(-1);
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const criterionRevisions = new Map<string, number>();
  for (const message of messages) {
    for (const id of message.supplementCriterionIds ?? []) {
      const key = `${message.runId}/${id}`;
      criterionRevisions.set(key, Math.max(criterionRevisions.get(key) ?? 0, message.revision ?? 0));
    }
  }
  const saved = useLiveQuery(async () => await db.chatDrafts.get(projectId) ?? null, [projectId]);
  const [edit, setEdit] = useState<{ draft: ChatDraft; seen: string[] }>();
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const saving = useRef<Promise<ChatDraft | undefined>>();
  const composing = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages.length, ideating]);
  useEffect(() => {
    if (saved?.id === edit?.draft.id) setEdit(undefined);
  }, [saved?.id, edit?.draft.id]);

  const runOpen = !!lastRun && OPEN_RUN.includes(lastRun.status);
  const canSend = writable && !ideating && !workspaceBusy && !runOpen && !sending;
  const canSupplement = writable && !sending && acceptsSupplement(lastRun);
  const inputDraft = edit?.draft ?? saved ?? undefined;
  const text = chatDraftText(inputDraft);

  const changeText = (value: string) => {
    const next: ChatDraft = { projectId, id: uid('d_'), text: value };
    const seen = edit?.seen ?? saved?.returned?.map((m) => m.id) ?? [];
    setEdit({ draft: next, seen });
    saving.current = editChatDraft(next, seen).catch(() => {
      toast.error('草稿保存失败，请重新编辑后再发送。');
      return undefined;
    });
  };

  const send = async (t: string, fromInput = false) => {
    const v = t.trim();
    const supplement = fromInput && canSupplement;
    if (submitting.current || !v || (!canSend && !supplement)) return;
    submitting.current = true;
    setSending(true);
    try {
      const persisted = await saving.current;
      if (fromInput && edit && persisted?.id !== edit.draft.id) return;
      const accepted = supplement
        ? await submitSupplement(projectId, lastRun!.id, inputDraft!.id, v)
        : await sendIdeation(projectId, v, false, { expectedRunId: lastRun?.id, draftId: fromInput ? inputDraft?.id : undefined });
      if (accepted && fromInput) setEdit((current) => current?.draft.id === inputDraft?.id ? undefined : current);
      if (!accepted) toast.info('运行状态已变化，输入仍保存在草稿里。');
    } catch {
      toast.error('提交失败，请检查草稿后重试。');
    } finally {
      submitting.current = false;
      setSending(false);
    }
  };
  const example = EXAMPLES.find((e) => e.id === project?.example);
  const showFollowUps = project?.currentVersion === 1 && !project.mainNote && draft?.status === 'confirmed'
    && (lastRun?.status === 'delivered' || lastRun?.status === 'failed' || lastRun?.status === 'cancelled');
  const showReplayControls = lastRun?.replayPaused && lastRun.status === 'running' && lastRun.stage === 'engineer';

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
            if (draft && m.revision === draft.revision) return <PlanCard key={m.id} draft={draft} writable={writable && !workspaceBusy && !runOpen} />;
            return <div key={m.id} className="text-[11.5px] text-muted-foreground">— {m.content}（已被修订 {draft?.revision} 取代）—</div>;
          }
          if (m.role === 'user') {
            return (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-[10px] bg-accent px-3 py-2">
                  {m.content}
                  {m.supplementStatus && (
                    <SupplementOutcome message={m} run={m.runId ? runsById.get(m.runId) : undefined} project={project}
                      criterionIds={(m.supplementCriterionIds ?? []).filter((id) => criterionRevisions.get(`${m.runId}/${id}`) === (m.revision ?? 0))}
                      writable={writable} busy={workspaceBusy} onWithdraw={() => withdrawSupplement(projectId, m.id)} />
                  )}
                </div>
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
                {m.options && m.options.length > 0 && (m.kind !== 'change_request' || (lastRun?.id === m.runId
                  && lastRun?.status === 'awaiting_confirmation' && lastRun?.changeRequest
                  && (!lastRun.changeRequestMessageId || lastRun.changeRequestMessageId === m.id))) && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {m.options.map((o) => (
                      <button
                        key={o.label}
                        disabled={m.kind === 'change_request' ? !writable || workspaceBusy || ideating : !canSend}
                        title={o.impact}
                        className="rounded-lg border px-2.5 py-1 text-left text-[12px] hover:border-primary disabled:opacity-40"
                        onClick={() => (m.kind === 'change_request' && m.runId ? resolveChangeRequest(m.runId, o.label, m.id) : send(o.label))}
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
        {project?.guidedReplay && draft?.status === 'draft' && <p className="mb-2 text-[11.5px] text-muted-foreground">
          {draft.kind === 'initial' ? '确认方案卡，生成可用的待办 v1。' : '确认方案卡，开始生成筛选功能。回放会留出时间让你补充或取消。'}
        </p>}
        {project?.guidedReplay && showFollowUps && <p className="mb-2 text-[11.5px] text-muted-foreground">
          先在预览里添加待办，再点「继续演示」生成筛选功能。
        </p>}
        {showReplayControls && (
          <div className="mb-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-[11.5px]" data-testid="guided-replay-controls">
            <p className="text-muted-foreground">内置回放会在代码生成步骤等待。提交补充后，可以继续交付或取消本次运行。</p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {!text && <button type="button" disabled={!canSupplement || saved === undefined} className="rounded border px-2 py-1 disabled:opacity-40" onClick={() => {
                changeText(TODO_DEFAULT_ACTIVE.text);
                inputRef.current?.focus();
              }}>填入「{TODO_DEFAULT_ACTIVE.text}」</button>}
              <button type="button" disabled={!writable || sending} className="rounded bg-primary px-2 py-1 text-primary-foreground disabled:opacity-40" onClick={() => continueGuidedReplay(lastRun.id)}>继续回放</button>
              <button type="button" disabled={!writable || sending} className="rounded border px-2 py-1 disabled:opacity-40" onClick={() => cancelRun(lastRun.id)}>取消本次回放</button>
            </div>
          </div>
        )}
        {lastRun && runOpen && <div className="mb-2 text-[11.5px] text-muted-foreground">
          {STATUS_LABEL[lastRun.status]} · {acceptsSupplement(lastRun) ? '补充会在当前步骤结束后处理' : '输入保存在项目草稿中'}
        </div>}
        <div className="flex items-end gap-2 rounded-[10px] border bg-card p-2 focus-within:border-primary">
          <textarea
            ref={inputRef}
            data-testid="chat-input"
            className="max-h-40 min-h-[40px] flex-1 resize-none bg-transparent px-1 text-[13px] outline-none placeholder:text-muted-foreground"
            placeholder={acceptsSupplement(lastRun) ? '为本次运行补充要求…' : project?.currentVersion ? `基于 v${project.currentVersion} 描述新功能…` : '描述你想做的应用…'}
            value={text}
            disabled={!writable || saved === undefined}
            onChange={(e) => changeText(e.target.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat) void send(text, true);
            }}
          />
          <button aria-label={acceptsSupplement(lastRun) ? '补充到本次' : '发送'} data-testid="chat-send" disabled={(!canSend && !canSupplement) || !text.trim()} className="flex h-8 min-w-8 shrink-0 items-center justify-center rounded-lg bg-primary px-2 text-[12px] font-semibold text-primary-foreground disabled:opacity-30" onClick={() => send(text, true)}>
            {acceptsSupplement(lastRun) ? '补充到本次' : <ArrowUp size={16} />}
          </button>
        </div>
      </div>
    </div>
  );
}
