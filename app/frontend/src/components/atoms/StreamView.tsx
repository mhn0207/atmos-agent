import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { streamingView } from '@/lib/changeset';
import { db } from '@/lib/db';
import { bridge } from '@/lib/bridge';
import { useUI } from '@/lib/store';
import { useRunStats } from './RunPanel';

const TYPE_STYLE: Record<string, string> = {
  stage: 'text-foreground', call: 'text-info', retry: 'text-warning', commit: 'text-primary', verify: 'text-foreground',
  fix: 'text-warning', stale: 'text-muted-foreground', info: 'text-muted-foreground', error: 'text-destructive', deliver: 'text-primary',
};

export default function StreamView({ projectId }: { projectId: string }) {
  const stream = useUI((s) => s.stream);
  const events = useLiveQuery(() => db.events.where('projectId').equals(projectId).sortBy('at'), [projectId]) || [];
  const lastRun = useLiveQuery(async () => (await db.runs.where('projectId').equals(projectId).sortBy('startedAt')).at(-1), [projectId]);
  const stats = useRunStats(lastRun?.id);
  const [stale, setStale] = useState(bridge.staleCount);
  const codeRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const off = bridge.onStale(() => setStale(bridge.staleCount));
    return () => { off(); };
  }, []);
  useEffect(() => { if (codeRef.current) codeRef.current.scrollTop = codeRef.current.scrollHeight; }, [stream?.text]);
  const view = stream && stream.agent === '工程师' ? streamingView(stream.text) : null;

  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(0,1.2fr)_minmax(0,1fr)]" data-testid="stream-view">
      <div className="flex min-h-0 flex-col border-b">
        <div className="panel-title">
          <span>代码流 {stream ? `· ${stream.agent} · ${stream.stage}` : ''}</span>
          {stream && <span className="normal-case tracking-normal"><span className="pulse-dot mr-1" />{stream.text.length} 字符</span>}
        </div>
        {view && (
          <div className="flex flex-wrap gap-1 border-b px-3 py-1.5 text-[11px]">
            {view.closed.map((c) => <span key={c} className="rounded bg-primary/15 px-1.5 font-code text-primary">✓ {c}</span>)}
            {view.writing && <span className="rounded bg-warning/15 px-1.5 font-code text-warning">✎ 正在写入 {view.writing}（未闭合，暂存不提交）</span>}
          </div>
        )}
        <pre ref={codeRef} className="scroll-thin font-code min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11.5px] text-muted-foreground">
          {stream ? stream.text || '等待首 token…' : '当前没有正在进行的模型调用。'}
        </pre>
        {stream?.reasoning && (
          <div className="max-h-24 overflow-auto border-t px-3 py-1.5 text-[11px] text-muted-foreground">
            <b>服务商返回的推理摘要：</b>{stream.reasoning.slice(-800)}
          </div>
        )}
      </div>
      <div className="flex min-h-0 flex-col">
        <div className="panel-title">
          <span>协作时间线 · 阶段进度</span>
          <span className="normal-case tracking-normal">已丢弃过期预览事件 {stale}</span>
        </div>
        {stats && Object.keys(stats.byStage).length > 0 && (
          <div className="flex flex-wrap gap-1.5 border-b px-3 py-1.5 text-[11px]">
            {Object.entries(stats.byStage).map(([s, b]) => (
              <span key={s} className="rounded-md bg-accent px-1.5">{s}：{b.calls} 次 · {b.tokens ? `${b.tokens} tok` : 'tok 未知'} · {(b.ms / 1000).toFixed(1)}s</span>
            ))}
          </div>
        )}
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-1.5" data-testid="timeline">
          {events.length === 0 && <p className="text-muted-foreground">暂无事件</p>}
          {events.map((e) => (
            <div key={e.id} className="flex gap-2 py-0.5 text-[11.5px]">
              <span className="font-code shrink-0 text-muted-foreground/60">{new Date(e.at).toLocaleTimeString()}</span>
              {e.agent && <span className="shrink-0 text-muted-foreground">{e.agent}</span>}
              <span className={TYPE_STYLE[e.type] || ''}>{e.text}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
