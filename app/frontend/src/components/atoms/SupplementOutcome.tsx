import { useLiveQuery } from 'dexie-react-hooks';
import { toast } from 'sonner';
import { db, type ChatMessage, type Project, type Run } from '@/lib/db';
import { isWorkspaceBusy, latestRecords, matchesVerification, previewCommit, short } from '@/lib/orchestrator';

export default function SupplementOutcome({ message, run, project, criterionIds, writable, busy, onWithdraw }: {
  message: ChatMessage;
  run?: Run;
  project?: Project;
  criterionIds: string[];
  writable: boolean;
  busy: boolean;
  onWithdraw: () => void;
}) {
  const applied = message.supplementStatus === 'applied';
  const currentVerification = !!run?.headSha && run.lastVerifiedSha === run.headSha && run.lastVerifiedRevision === run.planRevision;
  const records = useLiveQuery(async () => {
    if (!applied || !run || !currentVerification) return [];
    return db.records.where('runId').equals(run.id).filter((record) => matchesVerification(run, record)).toArray();
  }, [applied, run?.id, run?.headSha, run?.planRevision, run?.verificationEpoch, currentVerification]);
  const verified = run && currentVerification ? latestRecords((records ?? []).filter((r) => r.runId === run.id && matchesVerification(run, r))) : [];
  const delivered = applied && run?.status === 'delivered' && run.deliveredSha
    ? { projectId: run.projectId, sha: run.deliveredSha, tag: `v${run.version}` } : undefined;
  const failed = applied && run?.status === 'failed';
  const cancelled = applied && run?.status === 'cancelled';
  const stopped = failed || cancelled || message.supplementStatus === 'returned';
  const blockingRecord = failed && verified.find((r) => r.verdict === 'fail' && r.required && !criterionIds.includes(r.criterionId));

  let label: string;
  switch (message.supplementStatus) {
    case 'queued': label = '已收到，将在当前步骤结束后处理'; break;
    case 'applying': label = run?.supplementProposal?.messageIds.includes(message.id) ? '正在应用 · 等待确认' : '正在应用'; break;
    case 'withdrawn': label = '已撤回'; break;
    case 'returned': label = '已退回草稿'; break;
    default:
      if (delivered) label = `已交付 ${delivered.tag}`;
      else if (failed) label = verified.some((r) => r.verdict === 'fail') ? '验收未通过' : '本次未交付';
      else if (cancelled) label = '已应用 · 本次已取消';
      else if (run?.status === 'delivering') label = '已应用 · 正在交付';
      else if (run?.status === 'interrupted') label = '已应用 · 等待继续';
      else if (run?.status === 'needs_fix') label = '已应用 · 正在修复';
      else if (run?.status === 'awaiting_confirmation' && run.stage === 'verify') label = '已应用 · 等待人工验收';
      else if (run?.status === 'stopping') label = '已应用 · 正在停止';
      else label = '已应用 · 待验收';
  }

  const currentVersion = project?.mainNote ? '当前版本已手动恢复' : project?.currentVersion ? `当前可用 v${project.currentVersion}` : '暂无可用版本';
  const criteria = run?.criteria?.filter((c) => criterionIds.includes(c.id)) ?? [];
  const superseded = (message.supplementCriterionIds?.length ?? 0) > criterionIds.length;
  const openVersion = async () => {
    if (!delivered || isWorkspaceBusy()) return;
    try {
      const { projectId, sha, tag } = delivered;
      await previewCommit(projectId, sha, `${tag} @ ${short(sha)}（历史，只读）`, tag);
      document.querySelector('[aria-label="预览与代码"]')?.scrollIntoView({ block: 'nearest' });
    } catch {
      toast.error('无法打开该版本，请从 Git 面板重试。');
    }
  };

  return (
    <div className="mt-1 text-[11.5px] text-muted-foreground" data-testid="supplement-outcome">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span role="status" data-testid="supplement-status" className={delivered ? 'font-medium text-primary' : failed ? 'font-medium text-destructive' : undefined}>
          {label}{stopped && project && ` · ${currentVersion}`}
        </span>
        {message.supplementStatus === 'queued' && <button type="button" disabled={!writable} className="underline disabled:opacity-40" onClick={onWithdraw}>撤回</button>}
        {delivered && <button type="button" disabled={busy} className="font-medium text-foreground underline disabled:opacity-40" onClick={openVersion}>打开 {delivered.tag}</button>}
      </div>
      {applied && (criteria.length > 0 || superseded || failed || delivered) && (
        <details className="mt-1 border-t pt-1" data-testid="supplement-evidence">
          <summary className="cursor-pointer font-medium text-foreground">{failed ? '查看失败原因' : '查看对应验收'}</summary>
          <div className="mt-1 space-y-1">
            {criteria.map((criterion) => {
              const result = verified.find((r) => r.criterionId === criterion.id);
              return (
                <div key={criterion.id} data-testid="supplement-criterion">
                  <p className="break-words"><span className="font-code">{criterion.id}</span> {criterion.title}{' · '}
                    <span className={result?.verdict === 'pass' ? 'text-primary' : result?.verdict === 'fail' ? 'text-destructive' : undefined}>
                      {result?.verdict === 'pass' ? '通过' : result?.verdict === 'fail' ? '未通过' : result?.verdict === 'unverified' ? '未验证' : stopped ? '未执行' : '待验收'}
                    </span>
                  </p>
                  {result?.observed && <p className="whitespace-pre-wrap break-all">{result.observed}</p>}
                </div>
              );
            })}
            {superseded && <p>部分验收规则已由本次运行中后续的补充更新。</p>}
            {!message.supplementCriterionIds && <p>这条历史补充未记录对应的验收项。</p>}
            {blockingRecord && <p className="whitespace-pre-wrap break-all">{blockingRecord.title}未通过。{blockingRecord.observed}</p>}
            {failed && run?.error && <p>{run.error}</p>}
          </div>
        </details>
      )}
    </div>
  );
}
