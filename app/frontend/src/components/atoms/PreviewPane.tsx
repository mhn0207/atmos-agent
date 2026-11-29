import { SandpackPreview, SandpackProvider, useSandpack } from '@codesandbox/sandpack-react';
import { Crosshair } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { bridge, selectionMessage, setSelectionMode } from '@/lib/bridge';
import { uid } from '@/lib/db';
import { isWorkspaceBusy, llmEndpoint, submitVisualEdit } from '@/lib/orchestrator';
import { toSandpack, type PreviewTag } from '@/lib/preview';
import { useUI, type PreviewState } from '@/lib/store';
import type { SelectionSite } from '@/lib/visual-edit';

function Listener({ tag }: { tag: PreviewTag }) {
  const { listen } = useSandpack();
  useEffect(() => {
    let lastErr = '';
    let done = false;
    const unsub = listen((msg: any) => {
      if (msg.type === 'action' && msg.action === 'show-error') {
        lastErr = [msg.title, msg.path, msg.message].filter(Boolean).join('\n');
        bridge.emit({ kind: 'sandpack_error', ...tag, data: { message: lastErr } });
      }
      if (msg.type === 'done' && !done) {
        done = true;
        if (msg.compilatonError) {
          setTimeout(() => bridge.emit({ kind: 'build_error', ...tag, data: { message: lastErr || '编译错误（bundler 未提供详情）' } }), 300);
        } else {
          bridge.emit({ kind: 'build_ok', ...tag, data: {} });
        }
      }
    });
    return () => unsub();
  }, [listen, tag]);
  return null;
}

export default function PreviewPane({ visible }: { visible: boolean }) {
  const preview = useUI((s) => s.preview);

  if (!preview) {
    return (
      <div className={`flex h-full items-center justify-center p-8 text-center text-muted-foreground ${visible ? '' : 'invisible absolute inset-0'}`}>
        <div>
          <p className="text-[15px] font-semibold text-foreground">暂无可用版本</p>
          <p className="mt-1">确认方案卡后，生成的应用会在这里实时预览。</p>
        </div>
      </div>
    );
  }
  return <PreviewSession key={preview.tag.sessionId} preview={preview} visible={visible} />;
}

function PreviewSession({ preview, visible }: { preview: PreviewState; visible: boolean }) {
  const { editableProjectId, storageNamespace, tag } = preview;
  const writable = useUI((s) => s.writable);
  const busy = useUI(isWorkspaceBusy);
  const sp = useMemo(() => toSandpack(preview.files, tag, llmEndpoint(), {
    selectable: !!editableProjectId,
    storage: storageNamespace ? { projectId: storageNamespace } : editableProjectId ? 'legacy' : 'memory',
  }), [preview.files, tag, editableProjectId, storageNamespace]);
  const stage = useRef<HTMLDivElement>(null);
  const request = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [picking, setPicking] = useState(false);
  const [site, setSite] = useState<SelectionSite | null>(null);
  const [instruction, setInstruction] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const enabled = visible && writable && !busy && !!editableProjectId;

  useEffect(() => {
    if (!sp.selectionSites?.size) return;
    function receive(event: MessageEvent) {
      const frame = stage.current?.querySelector('iframe')?.contentWindow ?? null;
      const message = selectionMessage(event, frame, tag);
      if (!message || !frame) return;
      if (message.kind === 'ready') {
        setReady(true);
        if (request.current) setSelectionMode(frame, tag, request.current);
        return;
      }
      if (message.request !== request.current) return;
      request.current = null;
      setPicking(false);
      setSite(message.id ? sp.selectionSites?.get(message.id) ?? null : null);
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [sp.selectionSites, tag]);

  useEffect(() => {
    if (!picking) return;
    function stopPicking() {
      request.current = null;
      setPicking(false);
      const frame = stage.current?.querySelector('iframe')?.contentWindow;
      if (frame) setSelectionMode(frame, tag, null);
    }
    if (!enabled) {
      stopPicking();
      return;
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') stopPicking();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, picking, tag]);

  function togglePicking() {
    const frame = stage.current?.querySelector('iframe')?.contentWindow;
    if (!frame || !enabled || !ready) return;
    request.current = request.current ? null : uid('pick');
    setPicking(!!request.current);
    setError('');
    setSelectionMode(frame, tag, request.current);
  }

  async function submit() {
    if (!enabled || !editableProjectId || !site || !instruction.trim() || submitting || picking) return;
    setSubmitting(true);
    setError('');
    try {
      await submitVisualEdit(editableProjectId, tag, site.id, instruction);
      setSite(null);
      setInstruction('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className={`flex h-full flex-col ${visible ? '' : 'pointer-events-none invisible absolute inset-0'}`}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b bg-card px-3 text-[11.5px]">
        <span className={`h-2 w-2 rounded-full ${preview.source === 'run' ? 'bg-warning' : 'bg-primary'}`} style={preview.source === 'run' ? { background: 'hsl(var(--warning))' } : undefined} />
        <span className="font-code truncate text-muted-foreground">{preview.label}</span>
        {editableProjectId ? (
          <button type="button" className="ml-auto inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 hover:bg-accent disabled:opacity-40"
            onClick={togglePicking} disabled={!enabled || !ready || submitting} aria-pressed={picking}>
            <Crosshair size={12} />{picking ? '退出圈选' : '圈选修改'}
          </button>
        ) : <span className="ml-auto font-code text-muted-foreground/70">session {tag.sessionId.slice(-6)}</span>}
      </div>
      {picking && <p role="status" className="border-b bg-card px-3 py-1 text-xs">点击高亮的元素，按 Esc 可退出圈选。</p>}
      {site && !picking && (
        <form className="grid shrink-0 gap-2 border-b bg-card p-3 text-xs" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <div className="flex items-center gap-2">
            <span className="min-w-0 truncate font-code" title={site.path}>{`<${site.tag}> · ${site.path}:${site.line}:${site.column}`}</span>
            <button type="button" className="ml-auto shrink-0 text-muted-foreground hover:text-foreground" onClick={() => { setSite(null); setInstruction(''); setError(''); }}>清除选区</button>
          </div>
          <label className="grid gap-1">
            希望如何修改这个元素？
            <textarea className="min-h-12 w-full resize-y rounded-md border bg-background px-2 py-1" rows={2}
              value={instruction} onChange={(e) => setInstruction(e.target.value)} disabled={!enabled || submitting} />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">对应源码、相关样式和回归规则会发给当前模型。</span>
            <button type="submit" disabled={!enabled || !instruction.trim() || submitting}
              className="ml-auto rounded-md bg-primary px-2 py-1 font-semibold text-primary-foreground disabled:opacity-40">提交修改</button>
          </div>
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </form>
      )}
      <div ref={stage} className="min-h-0 flex-1 bg-white">
        <SandpackProvider
          template="react-ts"
          files={sp.files}
          customSetup={{ dependencies: sp.dependencies, entry: sp.entry }}
          options={{ initMode: 'immediate', recompileMode: 'immediate', autorun: true }}
          style={{ height: '100%' }}
        >
          <Listener tag={tag} />
          <SandpackPreview style={{ height: '100%' }} showOpenInCodeSandbox={false} showRefreshButton />
        </SandpackProvider>
      </div>
    </div>
  );
}
