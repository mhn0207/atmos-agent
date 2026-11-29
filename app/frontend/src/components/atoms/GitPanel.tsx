import { useEffect, useState } from 'react';
import { Eye, GitBranch, GitCompare, History } from 'lucide-react';
import { GitWorkspace } from '@/lib/gitws';
import { branchFrom, isWorkspaceBusy, previewCommit, restoreMain, restorePreviewToMain, short } from '@/lib/orchestrator';
import { useUI } from '@/lib/store';

interface CommitRow { oid: string; message: string; time: number; parents: string[]; branches: string[] }

export default function GitPanel({ projectId }: { projectId: string }) {
  const tick = useUI((s) => s.gitTick);
  const writable = useUI((s) => s.writable);
  const busy = useUI(isWorkspaceBusy);
  const [commits, setCommits] = useState<CommitRow[]>([]);
  const [tags, setTags] = useState<Record<string, string[]>>({});
  const [branches, setBranches] = useState<{ name: string; oid: string }[]>([]);
  const [mainSha, setMainSha] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      const ws = new GitWorkspace(projectId);
      await ws.init();
      const list = await ws.allCommits();
      const tm = await ws.tagMap();
      const bs = await ws.listBranches();
      const bo = await Promise.all(bs.map(async (b) => ({ name: b, oid: await ws.resolve(b) })));
      const m = bs.includes('main') ? await ws.resolve('main') : null;
      if (!live) return;
      setCommits(list); setTags(tm); setBranches(bo); setMainSha(m);
    })();
    return () => { live = false; };
  }, [projectId, tick]);

  const labelOf = (c: CommitRow) => (tags[c.oid]?.length ? tags[c.oid].join(',') : c.branches[0] || short(c.oid));

  return (
    <div className="scroll-thin h-full overflow-y-auto" data-testid="git-panel">
      <div className="panel-title"><span>分支</span><span className="normal-case tracking-normal">{branches.length}</span></div>
      <div className="flex flex-wrap gap-1.5 p-3">
        {branches.length === 0 && <span className="text-muted-foreground">仓库为空 · 暂无可用版本</span>}
        {branches.map((b) => (
          <button key={b.name} disabled={busy} onClick={() => {
            if (b.name === 'main') {
              void restorePreviewToMain(projectId);
              useUI.getState().setRightTab('preview');
            } else void previewCommit(projectId, b.oid, `${b.name} @ ${short(b.oid)}`);
          }} title={b.name === 'main' ? '打开当前版本' : '预览该分支（只读）'}
            className={`rounded-md border px-2 py-0.5 font-code text-[11px] hover:bg-accent ${b.name === 'main' ? 'border-primary/60 text-primary' : b.name.startsWith('failed/') ? 'border-destructive/50 text-destructive' : b.name.startsWith('candidate/') ? 'text-warning' : ''}`}>
            {b.name} <span className="text-muted-foreground">{short(b.oid)}</span>
          </button>
        ))}
      </div>
      <div className="panel-title"><span>提交历史</span><span className="normal-case tracking-normal">{commits.length}</span></div>
      <div className="px-3 py-2 text-[11px] text-muted-foreground">
        预览 = 只读查看该 commit，不改变 main；开分支 = 新建 branch/*，main 不变；恢复 = 在 main 上新增一个内容等同该版本的提交，历史与 tag 全部保留。
      </div>
      {commits.map((c) => (
        <div key={c.oid} className="border-b px-3 py-2" data-testid="commit-row">
          <div className="flex items-center gap-1.5">
            <span className="font-code text-[11.5px] text-info">{short(c.oid)}</span>
            {tags[c.oid]?.map((t) => <span key={t} className="rounded-md bg-primary/15 px-1.5 font-code text-[10.5px] font-semibold text-primary">{t}</span>)}
            {c.branches.map((b) => <span key={b} className={`rounded-md border px-1 font-code text-[10px] ${b.startsWith('failed/') ? 'text-destructive' : 'text-muted-foreground'}`}>{b}</span>)}
            {c.oid === mainSha && <span className="rounded-md bg-accent px-1 text-[10px]">HEAD</span>}
            <span className="ml-auto text-[10.5px] text-muted-foreground">{new Date(c.time * 1000).toLocaleTimeString()}</span>
          </div>
          <div className="mt-0.5 text-[12px]">{c.message}</div>
          <div className="mt-1 flex flex-wrap gap-1">
            <button disabled={busy} className="inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[11px] hover:bg-accent disabled:opacity-40" onClick={() => previewCommit(projectId, c.oid, `${labelOf(c)} @ ${short(c.oid)}（历史，只读）`)}><Eye size={11} />预览</button>
            <button className="inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[11px] hover:bg-accent" onClick={() => { useUI.getState().setDiffPair({ from: c.parents[0] || c.oid, to: c.oid }); useUI.getState().setRightTab('diff'); }}><GitCompare size={11} />查看改动</button>
            <button disabled={!writable} className="inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[11px] hover:bg-accent disabled:opacity-40" onClick={() => { const n = window.prompt('新分支名（将创建 branch/<名称>）', `from-${short(c.oid)}`); if (n) branchFrom(projectId, c.oid, n); }}><GitBranch size={11} />开分支</button>
            {mainSha && c.oid !== mainSha && (
              <button disabled={!writable || busy} className="inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[11px] hover:bg-accent disabled:opacity-40" onClick={() => { if (window.confirm(`把当前版本（main）恢复到 ${labelOf(c)}？会在 main 上新增一个恢复提交，不删除历史。`)) restoreMain(projectId, c.oid, labelOf(c)); }}><History size={11} />恢复到此</button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
