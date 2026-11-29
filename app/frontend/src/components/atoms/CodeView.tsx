import { useState } from 'react';
import { Download, Pencil, Play, RotateCcw } from 'lucide-react';
import { isEditableAppFile } from '@/lib/capabilities';
import { downloadAppZip } from '@/lib/export-app';
import type { FileMap } from '@/lib/gitws';
import { isWorkspaceBusy, restorePreviewToMain, submitCodeEdit } from '@/lib/orchestrator';
import { useUI } from '@/lib/store';

interface EditDraft { baseSha: string; files: FileMap }

const buttonClass = 'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11.5px] hover:bg-accent disabled:opacity-40';

export default function CodeView({ projectId, projectName, hasCurrentVersion }: { projectId: string; projectName: string; hasCurrentVersion: boolean }) {
  const files = useUI((s) => s.viewFiles);
  const selected = useUI((s) => s.selectedFile);
  const label = useUI((s) => s.viewLabel);
  const preview = useUI((s) => s.preview);
  const writable = useUI((s) => s.writable);
  const busy = useUI(isWorkspaceBusy);
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');

  const path = selected && selected in files ? selected : Object.keys(files).find((p) => p === '/src/App.tsx') || Object.keys(files)[0];
  if (!path) return <div className="p-6 text-muted-foreground">暂无代码。生成后可在左侧文件树中选择文件查看。</div>;
  const current = preview?.editableProjectId === projectId;
  const activeDraft = current && draft?.baseSha === preview.tag.sha ? draft : null;
  const editablePath = isEditableAppFile(path);
  const canEdit = current && writable && !busy && !saving;
  const changeCount = activeDraft ? Object.keys(activeDraft.files).length : 0;
  const lines = files[path].split('\n');

  function editFile(content: string) {
    if (!activeDraft || !canEdit || !editablePath) return;
    const changes = { ...activeDraft.files };
    if (content === files[path]) delete changes[path];
    else changes[path] = content;
    setDraft({ ...activeDraft, files: changes });
    setError('');
  }

  async function submit() {
    if (!activeDraft || !canEdit || !changeCount) return;
    setSaving(true);
    setError('');
    try {
      await submitCodeEdit(projectId, activeDraft.baseSha, activeDraft.files);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function download() {
    if (!preview || exporting) return;
    setExporting(true);
    setError('');
    try {
      await downloadAppZip(files, preview.tag.sha, projectName);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b bg-card px-3 text-[11.5px]">
        <span className="truncate font-code" title={path}>{path}</span>
        <span className="shrink-0 text-muted-foreground">{activeDraft && editablePath ? '草稿' : `只读 · ${lines.length} 行`}</span>
        <span className="ml-auto truncate font-code text-muted-foreground">{label}</span>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card px-3 py-1.5">
        {!current && hasCurrentVersion && preview?.source === 'view' && (
          <button className={buttonClass} disabled={busy} onClick={() => void restorePreviewToMain(projectId)}><RotateCcw size={12} />回到当前版本</button>
        )}
        {current && !activeDraft && (
          <button className={buttonClass} disabled={!canEdit || !editablePath} onClick={() => { setDraft({ baseSha: preview.tag.sha, files: {} }); setError(''); }}>
            <Pencil size={12} />编辑代码
          </button>
        )}
        {activeDraft && (
          <>
            <button className={buttonClass} disabled={!canEdit || !changeCount} onClick={submit}><Play size={12} />提交验收{changeCount ? ` · ${changeCount} 个文件` : ''}</button>
            <button className={buttonClass} disabled={!canEdit} onClick={() => { setDraft(null); setError(''); }}>放弃草稿</button>
          </>
        )}
        <button className={`${buttonClass} ml-auto`} disabled={!preview || exporting} onClick={download} title="下载当前查看的 Git 快照">
          <Download size={12} />{exporting ? '正在导出…' : '导出 ZIP'}
        </button>
      </div>
      {activeDraft && <p className="border-b px-3 py-1 text-[11px] text-muted-foreground">验收通过后交付新版。ZIP 导出当前 Git 快照。</p>}
      {error && <p role="alert" className="whitespace-pre-wrap border-b bg-destructive/10 px-3 py-1.5 text-[11.5px] text-destructive">{error}</p>}
      {activeDraft && editablePath ? (
        <textarea
          aria-label={`编辑 ${path}`}
          className="scroll-thin min-h-0 flex-1 resize-none bg-background p-3 font-code text-[12px] leading-[1.6] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary"
          value={activeDraft.files[path] ?? files[path]}
          onChange={(e) => editFile(e.target.value)}
          readOnly={!canEdit}
          spellCheck={false}
          wrap="off"
        />
      ) : (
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
      )}
    </div>
  );
}
