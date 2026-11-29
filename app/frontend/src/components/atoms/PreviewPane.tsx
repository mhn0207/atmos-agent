import { SandpackPreview, SandpackProvider, useSandpack } from '@codesandbox/sandpack-react';
import { useEffect, useMemo } from 'react';
import { bridge } from '@/lib/bridge';
import { llmEndpoint } from '@/lib/orchestrator';
import { toSandpack, type PreviewTag } from '@/lib/preview';
import { useUI } from '@/lib/store';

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
  const sp = useMemo(() => (preview ? toSandpack(preview.files, preview.tag, llmEndpoint()) : null), [preview]);

  if (!preview || !sp) {
    return (
      <div className={`flex h-full items-center justify-center p-8 text-center text-muted-foreground ${visible ? '' : 'invisible absolute inset-0'}`}>
        <div>
          <p className="text-[15px] font-semibold text-foreground">暂无可用版本</p>
          <p className="mt-1">确认方案卡后，生成的应用会在这里实时预览。</p>
        </div>
      </div>
    );
  }
  return (
    <div className={`flex h-full flex-col ${visible ? '' : 'pointer-events-none invisible absolute inset-0'}`}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b bg-card px-3 text-[11.5px]">
        <span className={`h-2 w-2 rounded-full ${preview.source === 'run' ? 'bg-warning' : 'bg-primary'}`} style={preview.source === 'run' ? { background: 'hsl(var(--warning))' } : undefined} />
        <span className="font-code truncate text-muted-foreground">{preview.label}</span>
        <span className="ml-auto font-code text-muted-foreground/70">session {preview.tag.sessionId.slice(-6)}</span>
      </div>
      <div className="min-h-0 flex-1 bg-white">
        <SandpackProvider
          key={preview.tag.sessionId}
          template="react-ts"
          files={sp.files}
          customSetup={{ dependencies: sp.dependencies, entry: sp.entry }}
          options={{ initMode: 'immediate', recompileMode: 'immediate', autorun: true }}
          style={{ height: '100%' }}
        >
          <Listener tag={preview.tag} />
          <SandpackPreview style={{ height: '100%' }} showOpenInCodeSandbox={false} showRefreshButton />
        </SandpackProvider>
      </div>
    </div>
  );
}
