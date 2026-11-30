import { db, uid, type ChatDraft, type ChatMessage, type Run, type RunStatus } from './db';
import { useUI } from './store';

export const EXECUTING: RunStatus[] = ['running', 'awaiting_preview', 'needs_fix'];
export const OPEN_RUN: RunStatus[] = [...EXECUTING, 'awaiting_confirmation', 'interrupted', 'stopping', 'delivering'];

export function acceptsSupplement(run: Run | undefined) {
  return !!run && !run.source && (EXECUTING.includes(run.status)
    || (run.status === 'awaiting_confirmation' && run.stage === 'verify' && !run.changeRequest));
}

export function canWriteProject(projectId: string) {
  const ui = useUI.getState();
  return ui.projectId === projectId && ui.writable;
}

export async function latestRun(projectId: string) {
  return (await db.runs.where('projectId').equals(projectId).sortBy('startedAt')).at(-1);
}

export function pendingSupplements(runId: string) {
  return db.messages.where('runId').equals(runId)
    .filter((m) => m.supplementStatus === 'queued' || m.supplementStatus === 'applying').sortBy('createdAt');
}

export async function clearChatDraft(projectId: string, draftId?: string) {
  if (draftId && (await db.chatDrafts.get(projectId))?.id === draftId) await db.chatDrafts.delete(projectId);
}

export function chatDraftText(draft?: ChatDraft) {
  return [...(draft?.returned ?? []).map((m) => m.text), draft?.text].filter(Boolean).join('\n\n');
}

export function editChatDraft(draft: ChatDraft, seen: string[]) {
  if (!canWriteProject(draft.projectId)) return Promise.resolve(undefined);
  return db.transaction('rw', [db.chatDrafts, db.projects], async () => {
    if (!(await db.projects.get(draft.projectId))) return;
    const current = await db.chatDrafts.get(draft.projectId);
    // A stop may return messages while the textarea still shows the previous draft.
    const returned = current?.returned?.filter((m) => !seen.includes(m.id));
    const updated = { ...draft, returned };
    await db.chatDrafts.put(updated);
    return updated;
  });
}

export async function returnSupplements(projectId: string, messages: ChatMessage[]) {
  if (!messages.length) return;
  const draft = await db.chatDrafts.get(projectId);
  await db.chatDrafts.put({
    projectId, id: uid('d_'),
    text: draft?.text ?? '',
    returned: [...messages.map((m) => ({ id: m.id, text: m.content })), ...(draft?.returned ?? [])],
  });
  for (const m of messages) await db.messages.update(m.id, { supplementStatus: 'returned' });
}

export function admitSupplement(projectId: string, expectedRunId: string, messageId: string, text: string, draftId = messageId) {
  return db.transaction('rw', [db.runs, db.messages, db.chatDrafts], async () => {
    if (!canWriteProject(projectId) || !text.trim()) return false;
    const existing = await db.messages.get(messageId);
    if (existing) return existing.projectId === projectId && existing.runId === expectedRunId && !!existing.supplementStatus;
    const run = await latestRun(projectId);
    if (run?.id !== expectedRunId || !acceptsSupplement(run)) return false;
    await db.messages.add({
      id: messageId, projectId, runId: expectedRunId, role: 'user', content: text.trim(),
      supplementStatus: 'queued', createdAt: Date.now(),
    });
    await clearChatDraft(projectId, draftId);
    await db.runs.update(run.id, {
      lastVerifiedSha: undefined, lastVerifiedRevision: undefined, verificationEpoch: (run.verificationEpoch ?? 0) + 1,
    });
    return true;
  });
}

export function withdrawSupplement(projectId: string, messageId: string) {
  return db.transaction('rw', db.messages, async () => {
    if (!canWriteProject(projectId)) return;
    const message = await db.messages.get(messageId);
    if (message?.projectId !== projectId || message.supplementStatus !== 'queued') return;
    await db.messages.update(messageId, { supplementStatus: 'withdrawn' });
  });
}
