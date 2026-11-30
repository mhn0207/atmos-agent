import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { toast } from 'sonner';
import { Boxes, Code2, GitBranch, GitCompare, Lock, Play, Plus, Radio, Settings2, Sparkles, Trash2, Zap } from 'lucide-react';
import ChatPanel from '@/components/atoms/ChatPanel';
import CodeView from '@/components/atoms/CodeView';
import DiffView from '@/components/atoms/DiffView';
import GitPanel from '@/components/atoms/GitPanel';
import PreviewPane from '@/components/atoms/PreviewPane';
import RunPanel, { useRunStats } from '@/components/atoms/RunPanel';
import SettingsDialog from '@/components/atoms/SettingsDialog';
import StreamView from '@/components/atoms/StreamView';
import { db, getLlmSettings, uid } from '@/lib/db';
import { settingsLabel } from '@/lib/llm';
import { EXAMPLES, SAMPLE_PROMPTS } from '@/lib/examples';
import { acquireProjectLock } from '@/lib/lock';
import { createExampleProject, isWorkspaceBusy, reconcileProject, restorePreviewToMain, sendIdeation } from '@/lib/orchestrator';
import { useUI, type RightTab } from '@/lib/store';

const TABS: { key: RightTab; label: string; icon: typeof Play }[] = [
  { key: 'preview', label: '预览', icon: Play },
  { key: 'stream', label: '生成流', icon: Radio },
  { key: 'code', label: '代码', icon: Code2 },
  { key: 'git', label: 'Git', icon: GitBranch },
  { key: 'diff', label: '差异', icon: GitCompare },
];
const LAST_KEY = 'atoms-demo-last-project';

async function newProject(mode: 'ideation' | 'fast') {
  const id = uid('p_');
  await db.projects.add({ id, name: '新项目', createdAt: Date.now(), updatedAt: Date.now(), currentVersion: 0, mode, scopedPreviewStorage: true });
  return id;
}

function Welcome({ onOpen }: { onOpen: (id: string) => void }) {
  const [text, setText] = useState('');
  const [fast, setFast] = useState(false);
  const [busy, setBusy] = useState(false);
  const start = async (t: string) => {
    const v = t.trim();
    if (!v || busy) return;
    setBusy(true);
    const id = await newProject(fast ? 'fast' : 'ideation');
    onOpen(id);
    void sendIdeation(id, v, fast);
  };
  const openExample = async (id: string, guidedReplay = false) => {
    if (busy) return;
    setBusy(true);
    try {
      onOpen(await createExampleProject(id, guidedReplay));
    } catch {
      toast.error('打开内置演示失败，请重试。');
      setBusy(false);
    }
  };
  return (
    <div className="scroll-thin h-full overflow-y-auto">
      <div className="mx-auto grid max-w-[1120px] gap-8 px-6 py-12 lg:grid-cols-[1.25fr_1fr]">
        <div>
          <p className="font-code text-[12px] text-primary">ATOMS DEMO · 浏览器内的多 Agent 应用工厂</p>
          <h1 className="mt-3 text-[34px] font-bold leading-tight">说出想法，<br />拿到一个通过验收、带版本的 React 应用。</h1>
          <p className="mt-3 max-w-[560px] text-[14px] text-muted-foreground">
            产品 Agent 先和你构思并判断可行性，确认方案卡后由架构师、工程师和测试接力：多文件流式生成 → 浏览器内 Git 提交 → Sandpack 预览 → 逐条自动验收 → 最多 3 轮自愈 → 打 tag 交付。无需注册，数据只存在本浏览器。
          </p>
          <div className="mt-6 rounded-[10px] border bg-card p-3 focus-within:border-primary">
            <textarea data-testid="welcome-input" className="min-h-[84px] w-full resize-none bg-transparent text-[14px] outline-none placeholder:text-muted-foreground" placeholder="描述你想做的应用，例如：做一个 AI 聊天应用" value={text} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); start(text); } }} />
            <div className="flex items-center gap-2">
              <button onClick={() => setFast(!fast)} className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[12px] ${fast ? 'border-warning/40 text-warning' : 'text-muted-foreground hover:bg-accent'}`} aria-pressed={fast}>
                <Zap size={13} />{fast ? '快速模式：跳过构思与确认' : '构思模式（默认）'}
              </button>
              <button data-testid="welcome-start" disabled={!text.trim() || busy} onClick={() => start(text)} className="ml-auto inline-flex h-8 items-center gap-1 rounded-lg bg-primary px-3 text-[12.5px] font-semibold text-primary-foreground disabled:opacity-40">
                <Sparkles size={14} />开始构思
              </button>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {SAMPLE_PROMPTS.map((s) => (
              <button key={s.title} onClick={() => setText(s.text)} className="rounded-md border px-2 py-1 text-[12px] text-muted-foreground hover:border-primary hover:text-foreground">{s.title}</button>
            ))}
          </div>
        </div>
        <div className="space-y-3">
          <div className="rounded-[10px] border border-primary/30 bg-primary/5 p-4">
            <h2 className="text-base font-semibold">Agent 工作时，你也能改需求</h2>
            <p className="mt-1.5 text-[12.5px] text-muted-foreground">先生成待办 v1，再在添加筛选时补一句「默认显示未完成」。继续回放就会验收并交付新版。取消后可以继续用 v1。</p>
            <button type="button" data-testid="open-guided-replay" disabled={busy} onClick={() => openExample('todo', true)} className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12.5px] font-semibold text-primary-foreground disabled:opacity-40">
              <Play size={13} />体验途中补充
            </button>
            <p className="mt-2 text-[11.5px] text-muted-foreground">内置回放 · 无需模型 Key</p>
          </div>
          {EXAMPLES.map((ex) => (
            <button key={ex.id} data-testid="open-example" disabled={busy} onClick={() => openExample(ex.id)} className="w-full rounded-[10px] border p-4 text-left hover:border-primary disabled:opacity-40">
              <div className="flex items-center gap-2 font-semibold"><Boxes size={15} className="text-primary" />{ex.title}</div>
              <p className="mt-1 text-[12px] text-muted-foreground">{ex.desc}</p>
            </button>
          ))}
          <div className="rounded-[10px] border p-4 text-[11.5px] text-muted-foreground">
            构建、预览、Git 与项目存储都在浏览器内完成；只有模型调用经过同源 /api/v1/llm 代理（凭证在服务端，匿名限流与每日额度）。可在右上角改用自己的 OpenAI 兼容接口。
          </div>
        </div>
      </div>
    </div>
  );
}

function TopStats({ projectId }: { projectId: string }) {
  const lastRun = useLiveQuery(async () => (await db.runs.where('projectId').equals(projectId).sortBy('startedAt')).at(-1), [projectId]);
  const stats = useRunStats(lastRun?.id);
  if (!lastRun) return null;
  const tokens = stats?.tokens ? stats.tokens.toLocaleString() : stats?.replay ? '0（回放）' : '未知';
  return <span className="hidden font-code text-[11.5px] text-muted-foreground xl:inline">Token {tokens} · 耗时 {(((lastRun.wallMs ?? Date.now() - lastRun.startedAt)) / 1000).toFixed(0)}s</span>;
}

export default function Index() {
  const projectId = useUI((s) => s.projectId);
  const writable = useUI((s) => s.writable);
  const rightTab = useUI((s) => s.rightTab);
  const projects = useLiveQuery(() => db.projects.orderBy('updatedAt').reverse().toArray(), []) || [];
  const project = projects.find((p) => p.id === projectId);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [readOnlyProject, setReadOnlyProject] = useState<string | null>(null);
  const [model, setModel] = useState('');

  useEffect(() => { getLlmSettings().then((s) => setModel(settingsLabel(s))); }, [settingsOpen]);

  useEffect(() => {
    const last = localStorage.getItem(LAST_KEY);
    if (last) db.projects.get(last).then((p) => {
      if (!p || useUI.getState().projectId) return;
      useUI.getState().setWritable(false);
      useUI.getState().setProject(p.id);
    });
  }, []);

  useEffect(() => {
    if (!projectId) return;
    localStorage.setItem(LAST_KEY, projectId);
    let released = false;
    let writable = false;
    useUI.getState().setWritable(false);
    const lock = acquireProjectLock(projectId, (w) => {
      writable = w;
      setReadOnlyProject(w ? null : projectId);
      if (!w) useUI.getState().setWritable(false);
      void (async () => {
        try {
          if (w) await reconcileProject(projectId);
          await restorePreviewToMain(projectId);
        } catch {
          if (!released) toast.error('项目恢复未完成，请重新打开项目重试。');
        } finally {
          if (!released && writable === w && useUI.getState().projectId === projectId) useUI.getState().setWritable(w);
        }
      })();
    });
    return () => { released = true; lock.release(); };
  }, [projectId]);

  const open = (id: string | null) => {
    if (isWorkspaceBusy() || useUI.getState().ideating) {
      toast.error('当前运行结束后可以切换项目。');
      return;
    }
    if (id !== projectId) useUI.getState().setWritable(false);
    useUI.getState().setProject(id);
    if (!id) localStorage.removeItem(LAST_KEY);
  };
  const remove = async () => {
    if (!project || isWorkspaceBusy() || !window.confirm(`删除项目「${project.name}」？本地仓库与记录都会清除。`)) return;
    const id = project.id;
    open(null);
    await Promise.all([db.projects.delete(id), db.messages.where('projectId').equals(id).delete(), db.runs.where('projectId').equals(id).delete(), db.records.where('projectId').equals(id).delete(), db.events.where('projectId').equals(id).delete(), db.calls.where('projectId').equals(id).delete(), db.drafts.delete(id), db.chatDrafts.delete(id)]);
    indexedDB.deleteDatabase(`atoms-${id}`);
  };

  return (
    <div className="flex h-screen flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
        <button onClick={() => open(null)} className="flex items-center gap-2 font-bold" aria-label="返回首页">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-[13px] text-primary-foreground">A</span>Atoms Demo
        </button>
        <select aria-label="切换项目" className="max-w-[220px] rounded-lg border bg-card px-2 py-1 text-[12.5px]" value={projectId || ''} onChange={(e) => open(e.target.value || null)}>
          <option value="">— 选择项目 —</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}{p.currentVersion ? ` · v${p.currentVersion}` : ''}</option>)}
        </select>
        <button aria-label="新建项目" title="新建项目" onClick={() => open(null)} className="flex h-7 w-7 items-center justify-center rounded-[7px] border hover:bg-accent"><Plus size={14} /></button>
        {project && (
          <>
            <span className={`rounded-md px-1.5 py-0.5 font-code text-[11px] ${project.currentVersion ? 'bg-primary/15 text-primary' : 'bg-accent text-muted-foreground'}`}>{project.currentVersion ? `当前 v${project.currentVersion}` : '暂无可用版本'}</span>
            {project.mainNote && <span className="truncate text-[11px] text-warning">{project.mainNote}</span>}
            <button title={project.mode === 'fast' ? '快速模式' : '构思模式'} onClick={() => db.projects.update(project.id, { mode: project.mode === 'fast' ? 'ideation' : 'fast' })} disabled={!writable}
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] ${project.mode === 'fast' ? 'text-warning' : 'text-muted-foreground'}`}>
              <Zap size={12} />{project.mode === 'fast' ? '快速模式' : '构思模式'}
            </button>
            <button aria-label="删除项目" title="删除项目" onClick={remove} disabled={!writable} className="flex h-7 w-7 items-center justify-center rounded-[7px] border text-muted-foreground hover:text-destructive disabled:opacity-40"><Trash2 size={13} /></button>
          </>
        )}
        <div className="ml-auto flex items-center gap-3">
          {projectId && <TopStats projectId={projectId} />}
          <button onClick={() => setSettingsOpen(true)} className="inline-flex h-7 items-center gap-1.5 rounded-lg border px-2 font-code text-[11.5px] hover:bg-accent" data-testid="model-settings">
            <Settings2 size={13} />{model}
          </button>
        </div>
      </header>
      {projectId && !writable && readOnlyProject === projectId && (
        <div className="flex items-center gap-2 border-b bg-warning/15 px-3 py-1.5 text-[12px] text-warning">
          <Lock size={13} />该项目正在另一个标签页中编辑，当前标签页为只读模式；关闭另一个标签页后会自动切换为可写。
        </div>
      )}
      {!projectId || !project ? (
        <div className="min-h-0 flex-1"><Welcome onOpen={(id) => open(id)} /></div>
      ) : (
        <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(340px,30%)_minmax(240px,22%)_minmax(420px,1fr)]">
          <section className="min-h-0 border-b lg:border-b-0 lg:border-r" aria-label="对话与方案">
            <ChatPanel key={project.id} projectId={project.id} />
          </section>
          <section className="min-h-[50vh] border-b lg:min-h-0 lg:border-b-0 lg:border-r" aria-label="运行与验收">
            <RunPanel projectId={project.id} />
          </section>
          <section className="flex h-[70vh] min-h-0 flex-col lg:h-auto" aria-label="预览与代码">
            <nav className="flex h-9 shrink-0 items-center gap-0.5 border-b px-2">
              {TABS.map((t) => (
                <button key={t.key} onClick={() => useUI.getState().setRightTab(t.key)} data-testid={`tab-${t.key}`}
                  className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[12px] ${rightTab === t.key ? 'bg-accent font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
                  <t.icon size={13} />{t.label}
                </button>
              ))}
            </nav>
            <div className="relative min-h-0 flex-1">
              <PreviewPane visible={rightTab === 'preview'} />
              {rightTab === 'stream' && <div className="absolute inset-0"><StreamView projectId={project.id} /></div>}
              <div className="absolute inset-0" hidden={rightTab !== 'code'}>
                <CodeView key={project.id} projectId={project.id} projectName={project.name} hasCurrentVersion={project.currentVersion > 0} />
              </div>
              {rightTab === 'git' && <div className="absolute inset-0"><GitPanel projectId={project.id} /></div>}
              {rightTab === 'diff' && <div className="absolute inset-0"><DiffView projectId={project.id} /></div>}
            </div>
          </section>
        </main>
      )}
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </div>
  );
}
