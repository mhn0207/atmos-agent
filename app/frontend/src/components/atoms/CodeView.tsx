import { useUI } from '@/lib/store';

export default function CodeView() {
  const files = useUI((s) => s.viewFiles);
  const selected = useUI((s) => s.selectedFile);
  const label = useUI((s) => s.viewLabel);
  const path = selected && selected in files ? selected : Object.keys(files).find((p) => p === '/src/App.tsx') || Object.keys(files)[0];
  if (!path) return <div className="p-6 text-muted-foreground">暂无代码。生成后可在左侧文件树中选择文件查看。</div>;
  const lines = files[path].split('\n');
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b bg-card px-3 text-[11.5px]">
        <span className="font-code">{path}</span>
        <span className="text-muted-foreground">只读 · {lines.length} 行</span>
        <span className="ml-auto truncate font-code text-muted-foreground">{label}</span>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-auto bg-background" data-testid="code-view">
        <pre className="font-code text-[12px] leading-[1.6]">
          {lines.map((l, i) => (
            <div key={i} className="flex hover:bg-accent/50">
              <span className="w-12 shrink-0 select-none pr-3 text-right text-muted-foreground/50">{i + 1}</span>
              <span className="whitespace-pre pr-4">{l || ' '}</span>
            </div>
          ))}
        </pre>
      </div>
    </div>
  );
}
