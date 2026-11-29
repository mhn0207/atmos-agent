import { useEffect, useMemo, useState } from 'react';
import { diffLines } from 'diff';
import { GitWorkspace, appFiles, diffMaps, type DiffEntry } from '@/lib/gitws';
import { previewCommit, short } from '@/lib/orchestrator';
import { useUI } from '@/lib/store';

interface RefOpt { label: string; oid: string }

export default function DiffView({ projectId }: { projectId: string }) {
  const tick = useUI((s) => s.gitTick);
  const pair = useUI((s) => s.diffPair);
  const [refs, setRefs] = useState<RefOpt[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [entries, setEntries] = useState<DiffEntry[]>([]);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const ws = new GitWorkspace(projectId);
      await ws.init();
      const tags = (await ws.listTags()).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      const branches = await ws.listBranches();
      const opts: RefOpt[] = [];
      for (const t of tags) opts.push({ label: t, oid: await ws.resolve(t) });
      for (const b of branches) opts.push({ label: b, oid: await ws.resolve(b) });
      setRefs(opts);
      if (pair) { setFrom(pair.from); setTo(pair.to); return; }
      const tagOpts = opts.filter((o) => /^v\d+$/.test(o.label));
      const failed = opts.find((o) => o.label.startsWith('failed/'));
      if (tagOpts.length >= 2) { setFrom(tagOpts.at(-2)!.oid); setTo(tagOpts.at(-1)!.oid); }
      else if (tagOpts.length === 1 && failed) { setFrom(tagOpts[0].oid); setTo(failed.oid); }
      else if (opts.length) { setFrom(opts[0].oid); setTo(opts.at(-1)!.oid); }
    })();
  }, [projectId, tick, pair]);

  useEffect(() => {
    if (!from || !to) return;
    (async () => {
      const ws = new GitWorkspace(projectId);
      const a = appFiles(await ws.readTree(from));
      const b = appFiles(await ws.readTree(to));
      const d = diffMaps(a, b);
      setEntries(d);
      setOpen(d[0]?.path || null);
    })().catch(() => setEntries([]));
  }, [projectId, from, to]);

  const options = useMemo(() => {
    const list = [...refs];
    for (const v of [from, to]) if (v && !list.some((r) => r.oid === v)) list.push({ label: short(v), oid: v });
    return list;
  }, [refs, from, to]);
  const labelOf = (oid: string) => options.find((o) => o.oid === oid)?.label || short(oid);
  const sel = (v: string, set: (s: string) => void, name: string) => (
    <select aria-label={name} className="rounded-md border bg-background px-1.5 py-0.5 font-code text-[11.5px]" value={v} onChange={(e) => { useUI.getState().setDiffPair(null); set(e.target.value); }}>
      {options.map((o) => <option key={o.label + o.oid} value={o.oid}>{o.label} · {short(o.oid)}</option>)}
    </select>
  );

  return (
    <div className="flex h-full flex-col" data-testid="diff-view">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card px-3 py-1.5 text-[11.5px]">
        {sel(from, setFrom, '对比起点')}<span>→</span>{sel(to, setTo, '对比终点')}
        <span className="text-muted-foreground">{entries.length} 个文件变化</span>
        <div className="ml-auto flex gap-1">
          {from && <button className="rounded-md border px-2 py-0.5 hover:bg-accent" onClick={() => previewCommit(projectId, from, `${labelOf(from)}（只读）`)}>预览旧版</button>}
          {to && <button className="rounded-md border px-2 py-0.5 hover:bg-accent" onClick={() => previewCommit(projectId, to, `${labelOf(to)}（只读）`)}>预览新版</button>}
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-auto">
        {refs.length < 2 && <p className="p-4 text-muted-foreground">至少需要两个版本或分支才能对比。</p>}
        {entries.map((e) => (
          <div key={e.path} className="border-b">
            <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-accent" onClick={() => setOpen(open === e.path ? null : e.path)}>
              <span className={`w-10 text-[10.5px] font-semibold ${e.status === 'added' ? 'text-primary' : e.status === 'deleted' ? 'text-destructive' : 'text-warning'}`}>{e.status === 'added' ? '新增' : e.status === 'deleted' ? '删除' : '修改'}</span>
              <span className="font-code text-[12px]">{e.path}</span>
            </button>
            {open === e.path && (
              <pre className="font-code overflow-x-auto bg-background text-[11.5px] leading-[1.55]">
                {diffLines(e.before, e.after).flatMap((part, i) =>
                  part.value.replace(/\n$/, '').split('\n').map((l, j) => (
                    <div key={`${i}-${j}`} className={part.added ? 'bg-primary/10 text-primary' : part.removed ? 'bg-destructive/10 text-destructive' : 'text-muted-foreground'}>
                      <span className="inline-block w-5 select-none text-center">{part.added ? '+' : part.removed ? '-' : ' '}</span>{l}
                    </div>
                  )),
                )}
              </pre>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
