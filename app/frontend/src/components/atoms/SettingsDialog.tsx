import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DEFAULT_SETTINGS, getLlmSettings, saveLlmSettings } from '@/lib/db';
import {
  LOCAL_RELAY_PRESET, fetchProxyStatus, isLocalEndpoint, settingsLabel, testCustomConnection, type LlmSettings, type ProxyStatus,
} from '@/lib/llm';

export default function SettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [s, setS] = useState<LlmSettings>(DEFAULT_SETTINGS);
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  const [statusErr, setStatusErr] = useState('');
  const [steps, setSteps] = useState<{ step: string; ok: boolean; detail: string }[] | null>(null);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!open) return;
    getLlmSettings().then(setS);
    setSteps(null);
    fetchProxyStatus().then((x) => { setStatus(x); setStatusErr(''); }).catch((e) => setStatusErr(e?.message || '无法获取代理状态'));
  }, [open]);

  const save = async () => { await saveLlmSettings(s); onOpenChange(false); };
  const test = async () => {
    setTesting(true);
    setSteps(null);
    try { setSteps(await testCustomConnection(s.custom)); } finally { setTesting(false); }
  };
  const applyLocalRelay = () => {
    setSteps(null);
    setS({ ...s, provider: 'custom', preset: 'local-relay', custom: { baseUrl: LOCAL_RELAY_PRESET.baseUrl, model: LOCAL_RELAY_PRESET.model, apiKey: '' } });
  };
  const editCustom = (patch: Partial<LlmSettings['custom']>) => {
    const custom = { ...s.custom, ...patch };
    const stillPreset = s.preset === 'local-relay' && custom.baseUrl === LOCAL_RELAY_PRESET.baseUrl;
    setS({ ...s, custom, preset: stillPreset ? 'local-relay' : null });
  };
  const platform = status?.scopes.platform;
  const app = status?.scopes.app;
  const input = 'w-full rounded-lg border bg-background px-2.5 py-1.5 text-[12.5px] focus:border-primary focus:outline-none';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg border bg-popover">
        <DialogHeader><DialogTitle>模型设置</DialogTitle></DialogHeader>
        <div className="space-y-3 text-[12.5px]">
          <div className="grid grid-cols-2 gap-2">
            <button onClick={applyLocalRelay}
              className={`col-span-2 rounded-lg border p-2.5 text-left ${s.provider === 'custom' && s.preset === 'local-relay' ? 'border-primary bg-primary/10' : 'hover:bg-accent'}`}>
              <div className="font-semibold">预设：{LOCAL_RELAY_PRESET.name}</div>
              <div className="text-[11px] text-muted-foreground">Base URL {LOCAL_RELAY_PRESET.baseUrl} · 模型 {LOCAL_RELAY_PRESET.model} · API Key 请在下方自行填写，只存本地；保存后所有 Agent 默认使用它</div>
            </button>
            {(['builtin', 'custom'] as const).map((p) => (
              <button key={p} onClick={() => setS({ ...s, provider: p, preset: p === 'builtin' ? null : s.preset })}
                className={`rounded-lg border p-2.5 text-left ${s.provider === p ? 'border-primary bg-primary/10' : 'hover:bg-accent'}`}>
                <div className="font-semibold">{p === 'builtin' ? '平台内置 AI（默认）' : '自定义 OpenAI 兼容接口'}</div>
                <div className="text-[11px] text-muted-foreground">{p === 'builtin' ? '同源 /api/v1/llm 代理，凭证在服务端，免登录免 Key' : '浏览器直连你的接口，Key 仅存本地 IndexedDB'}</div>
              </button>
            ))}
          </div>

          {s.provider === 'builtin' ? (
            <div className="space-y-2">
              <label className="block">
                <span className="text-muted-foreground">模型（服务端白名单）</span>
                <select className={input} value={s.builtinModel} onChange={(e) => setS({ ...s, builtinModel: e.target.value })}>
                  {(platform?.models || [s.builtinModel]).map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
              {statusErr && <p className="text-destructive">代理状态获取失败：{statusErr}</p>}
              {platform && (
                <div className="rounded-lg border p-2.5 text-[11.5px] text-muted-foreground">
                  <div>今日匿名额度：请求 {platform.used_requests}/{platform.daily_requests} · Token {platform.used_tokens.toLocaleString()}/{platform.daily_tokens.toLocaleString()}</div>
                  <div>频率限制：每分钟 {platform.per_minute} 次；首 token 超时 {status!.first_token_timeout_s}s，总时长 {status!.total_timeout_s}s</div>
                  {app && <div>生成应用受限路由：{app.models.join(', ')} · 今日 {app.used_requests}/{app.daily_requests} 次</div>}
                  <div className="mt-1">超限时返回 429 + Retry-After，界面会提示等待时间或改用自定义接口。</div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <label className="block"><span className="text-muted-foreground">Base URL（OpenAI Chat Completions 协议，需支持 CORS 并允许 Authorization 头）</span>
                <input className={input} value={s.custom.baseUrl} onChange={(e) => editCustom({ baseUrl: e.target.value })} placeholder="https://api.openai.com/v1 或 http://127.0.0.1:端口/v1" /></label>
              <label className="block"><span className="text-muted-foreground">API Key</span>
                <input type="password" className={input} value={s.custom.apiKey} onChange={(e) => editCustom({ apiKey: e.target.value })} placeholder="sk-…" autoComplete="off" /></label>
              <label className="block"><span className="text-muted-foreground">模型名</span>
                <input className={input} value={s.custom.model} onChange={(e) => editCustom({ model: e.target.value })} /></label>
              <p className="text-[11.5px] font-medium">当前使用：{settingsLabel(s)}</p>
              <p className="text-[11px] text-warning">Key 只保存在当前浏览器的 IndexedDB，请求从浏览器直接发往该 Base URL，不经过平台服务器。请勿在公共设备上使用。</p>
              {isLocalEndpoint(s.custom.baseUrl) && (
                <p className="text-[11px] text-muted-foreground">检测到本机/内网地址：只有运行中转站的这台电脑的浏览器能访问；需中转站允许 CORS，并在 Chrome 弹出本地网络访问提示时选择允许。点「测试连接」查看详细诊断。</p>
              )}
              <button disabled={testing || !s.custom.baseUrl} onClick={test} className="h-8 rounded-lg border px-3 hover:bg-accent disabled:opacity-40">{testing ? '诊断中…' : '测试连接'}</button>
              {steps && (
                <div className="space-y-0.5 rounded-lg border p-2 text-[11.5px]">
                  {steps.map((x) => <div key={x.step}><span className={x.ok ? 'text-primary' : 'text-destructive'}>{x.ok ? '✓' : '✗'} {x.step}</span> <span className="whitespace-pre-wrap break-all text-muted-foreground">{x.detail}</span></div>)}
                </div>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button className="h-8 rounded-lg border px-3 hover:bg-accent" onClick={() => onOpenChange(false)}>取消</button>
            <button className="h-8 rounded-lg bg-primary px-3 font-semibold text-primary-foreground" onClick={save}>保存</button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
