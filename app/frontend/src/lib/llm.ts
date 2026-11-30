import { client } from '@/lib/api';

export type LlmErrorCode = 'rate_limit' | 'quota' | 'timeout' | 'network' | 'auth' | 'server' | 'bad_request' | 'model_not_allowed' | 'aborted';

export class LlmError extends Error {
  constructor(public code: LlmErrorCode, message: string, public retryAfter?: number) {
    super(message);
  }
  /** 环境类错误：可退避重试且不消耗修复预算 */
  get isTransient() {
    return ['rate_limit', 'timeout', 'network', 'server'].includes(this.code);
  }
}

export interface ChatMsg { role: 'system' | 'user' | 'assistant'; content: string }
export interface Usage { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
export interface CallResult {
  content: string;
  reasoning: string;
  usage: Usage | null;
  usageSource: 'api' | 'unknown';
  requestId: string;
  model: string;
  ttftMs: number | null;
  durationMs: number;
  finishReason?: string | null;
  /** 上游服务实际返回的模型名（可能与请求的模型别名不同） */
  upstreamModel?: string | null;
  /** 实际服务本次请求的提供方：relay（中转站）/ platform（平台网关）/ custom */
  provider?: string | null;
}

export interface CustomProvider { baseUrl: string; apiKey: string; model: string }
export type LlmPreset = 'local-relay' | 'deepseek';
export interface LlmSettings { provider: 'builtin' | 'custom'; builtinModel: string; custom: CustomProvider; preset?: LlmPreset | null }

/** 本机中转站预设（OpenAI Chat Completions 协议）；API Key 由用户在界面填写，只存本地 IndexedDB */
export const LOCAL_RELAY_PRESET = { name: '本机中转站（OpenAI 协议）', short: '本机中转站', baseUrl: 'http://127.0.0.1:3065/v1', model: 'cn-flash' } as const;

/** DeepSeek 官方接口预设（OpenAI 兼容协议，官方支持浏览器跨域）；用户只填自己的 API Key */
export const DEEPSEEK_PRESET = {
  name: 'DeepSeek 官方接口',
  short: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  models: ['deepseek-chat', 'deepseek-reasoner'],
} as const;

const PRESETS: Record<LlmPreset, { name: string; short: string; baseUrl: string; model: string }> = {
  'local-relay': LOCAL_RELAY_PRESET,
  deepseek: DEEPSEEK_PRESET,
};

/** 按 Base URL 反推预设（兼容旧数据里没有 preset 字段的设置） */
export function presetForBaseUrl(baseUrl: string): LlmPreset | null {
  const base = baseUrl.replace(/\/+$/, '').toLowerCase();
  if (base === DEEPSEEK_PRESET.baseUrl) return 'deepseek';
  if (base === LOCAL_RELAY_PRESET.baseUrl) return 'local-relay';
  return null;
}

/** 当前设置对应的预设；provider 不是 custom 时为 null */
export function presetOf(s: LlmSettings): LlmPreset | null {
  if (s.provider !== 'custom') return null;
  return s.preset ?? presetForBaseUrl(s.custom.baseUrl);
}

/** 是否正在使用本机/内网中转站（预设或自填本机地址） */
export function usesLocalRelay(s: LlmSettings): boolean {
  return s.provider === 'custom' && (presetOf(s) === 'local-relay' || isLocalEndpoint(s.custom.baseUrl));
}

/** 是否正在使用 DeepSeek 官方接口 */
export function usesDeepSeek(s: LlmSettings): boolean {
  return presetOf(s) === 'deepseek';
}

/** 界面显示的当前模型来源 */
export function settingsLabel(s: LlmSettings): string {
  if (s.provider !== 'custom') return `平台内置 AI · ${s.builtinModel}`;
  const preset = presetOf(s);
  if (preset) return `${PRESETS[preset].short} · ${s.custom.model}`;
  return `自定义接口 · ${s.custom.model}`;
}

/** 中转站需返回的 CORS 响应头（直接给用户照抄） */
export function corsHeadersHint(): string {
  const origin = typeof location !== 'undefined' ? location.origin : '*';
  return [
    `Access-Control-Allow-Origin: ${origin}`,
    'Access-Control-Allow-Methods: GET, POST, OPTIONS',
    'Access-Control-Allow-Headers: Authorization, Content-Type',
    'Access-Control-Allow-Private-Network: true',
  ].join('\n');
}

export interface StreamHandlers {
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  signal?: AbortSignal;
}

function codeFromStatus(status: number): LlmErrorCode {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404 || status === 400 || status === 422) return 'bad_request';
  return 'server';
}

async function* readSse(res: Response, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new LlmError('network', '响应体不可读');
  const dec = new TextDecoder();
  let buf = '';
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw new LlmError('aborted', '已取消');
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new LlmError('aborted', '已取消');
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (t.startsWith('data:')) yield t.slice(5).trim();
      }
    }
    if (buf.trim().startsWith('data:')) yield buf.trim().slice(5).trim();
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function callBuiltin(messages: ChatMsg[], model: string, maxTokens: number, h: StreamHandlers, route: 'chat' | 'app-chat'): Promise<CallResult> {
  const started = performance.now();
  let res: Response;
  try {
    // The demo proxy is anonymous. The SDK's browser stream does not forward an abort signal.
    res = await fetch(`/api/v1/llm/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'App-Host': window.location.origin },
      body: JSON.stringify({ messages, model, max_tokens: maxTokens }),
      signal: h.signal,
    });
  } catch (e) {
    if (h.signal?.aborted) throw new LlmError('aborted', '已取消');
    throw new LlmError('network', `无法连接模型代理：${(e as Error).message}`);
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    let code: LlmErrorCode = codeFromStatus(res.status);
    try {
      const j = await res.json();
      detail = j.detail || detail;
      if (j.code) code = j.code;
    } catch { /* ignore */ }
    const ra = Number(res.headers.get('Retry-After')) || undefined;
    throw new LlmError(code, detail, ra);
  }
  const out: CallResult = { content: '', reasoning: '', usage: null, usageSource: 'unknown', requestId: '', model, ttftMs: null, durationMs: 0 };
  for await (const data of readSse(res, h.signal)) {
    if (!data || data === '[DONE]') continue;
    let ev: any;
    try { ev = JSON.parse(data); } catch { continue; }
    if (ev.type === 'meta') { out.requestId = ev.request_id; out.model = ev.model; }
    else if (ev.type === 'delta') {
      if (out.ttftMs === null) out.ttftMs = Math.round(performance.now() - started);
      out.content += ev.content; h.onDelta?.(ev.content);
    } else if (ev.type === 'reasoning') { out.reasoning += ev.content; h.onReasoning?.(ev.content); }
    else if (ev.type === 'usage') { out.usage = ev.usage; out.usageSource = 'api'; }
    else if (ev.type === 'error') throw new LlmError(ev.code || 'server', ev.message, ev.retry_after || undefined);
    else if (ev.type === 'done') {
      out.finishReason = ev.finish_reason;
      out.provider = ev.provider || null;
      out.upstreamModel = ev.upstream_model || ev.model || null;
    }
  }
  out.durationMs = Math.round(performance.now() - started);
  if (!out.content) throw new LlmError('server', '模型返回空内容');
  return out;
}

/** 判断 Base URL 是否指向本机或内网（127.0.0.1 / localhost / 私有网段） */
export function isLocalEndpoint(base: string): boolean {
  try {
    const h = new URL(base).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h)
      || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  } catch { return false; }
}

/** 浏览器直连本机 / 内网中转站的已知限制说明 */
export function localEndpointNotes(base: string): string[] {
  if (!isLocalEndpoint(base)) return [];
  const notes: string[] = [];
  const pageHttps = typeof location !== 'undefined' && location.protocol === 'https:';
  if (pageHttps && base.startsWith('http://')) {
    notes.push('混合内容：当前页面是 https，目标是 http。Chrome/Edge/Firefox 把 127.0.0.1 和 localhost 视为可信来源，一般会放行；Safari 可能拦截。若被拦截，可让中转站提供 https，或改用平台内置代理。');
  }
  notes.push('本地网络访问：公网页面访问本机或内网地址时，Chrome 会先弹出「允许访问本地网络设备」的权限提示（新版 Local Network Access），请选择允许。旧版 Private Network Access 要求中转站对 OPTIONS 预检返回 Access-Control-Allow-Private-Network: true。');
  notes.push('CORS：中转站需对 OPTIONS 预检和实际请求返回 Access-Control-Allow-Origin（当前页面域名或 *）、Access-Control-Allow-Headers: Authorization, Content-Type，以及 Access-Control-Allow-Methods: GET, POST, OPTIONS。');
  notes.push('只有运行中转站的那台电脑上的浏览器能访问 127.0.0.1；换设备、发给别人或云端后端都访问不到。');
  return notes;
}

async function callCustom(messages: ChatMsg[], p: CustomProvider, maxTokens: number, h: StreamHandlers): Promise<CallResult> {
  const started = performance.now();
  const url = p.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.apiKey}` },
      body: JSON.stringify({ model: p.model, messages, stream: true, max_tokens: maxTokens, stream_options: { include_usage: true } }),
      signal: h.signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new LlmError('aborted', '已取消');
    const local = isLocalEndpoint(p.baseUrl) ? `本机/内网地址：请确认中转站正在运行、已允许本地网络访问，并对 OPTIONS 预检和实际请求返回以下响应头：\n${corsHeadersHint()}` : '';
    throw new LlmError('network', `请求失败（可能是网络或 CORS 不允许）：${(e as Error).message}${local ? '；' + local : ''}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const keyHint = res.status === 401 || res.status === 403
      ? '（API Key 无效或没有权限：请在「模型设置」中检查 Key 是否正确、是否有该模型的访问权限）'
      : '';
    throw new LlmError(codeFromStatus(res.status), `HTTP ${res.status}：${text.slice(0, 200)}${keyHint}`, Number(res.headers.get('Retry-After')) || undefined);
  }
  const out: CallResult = { content: '', reasoning: '', usage: null, usageSource: 'unknown', requestId: res.headers.get('x-request-id') || '', model: p.model, ttftMs: null, durationMs: 0 };
  for await (const data of readSse(res, h.signal)) {
    if (!data || data === '[DONE]') continue;
    let ev: any;
    try { ev = JSON.parse(data); } catch { continue; }
    if (ev.id && !out.requestId) out.requestId = ev.id;
    if (ev.model) out.upstreamModel = ev.model;
    out.provider = 'custom';
    if (ev.usage) { out.usage = ev.usage; out.usageSource = 'api'; }
    const d = ev.choices?.[0]?.delta;
    if (!d) continue;
    const r = d.reasoning_content || d.reasoning;
    if (typeof r === 'string' && r) { out.reasoning += r; h.onReasoning?.(r); }
    if (d.content) {
      if (out.ttftMs === null) out.ttftMs = Math.round(performance.now() - started);
      out.content += d.content; h.onDelta?.(d.content);
    }
  }
  out.durationMs = Math.round(performance.now() - started);
  if (!out.content) {
    if (out.reasoning) throw new LlmError('server', '模型只返回了推理内容、没有正文（可能是输出被 max_tokens 截断，请重试或换用 deepseek-chat）');
    throw new LlmError('server', '模型返回空内容（接口可能不支持流式）');
  }
  return out;
}

export async function callLlm(settings: LlmSettings, messages: ChatMsg[], maxTokens: number, h: StreamHandlers = {}): Promise<CallResult> {
  if (settings.provider === 'custom') return callCustom(messages, settings.custom, maxTokens, h);
  return callBuiltin(messages, settings.builtinModel, maxTokens, h, 'chat');
}

/** 环境错误指数退避重试 2 次；quota/auth 直接抛出 */
export async function callWithRetry(settings: LlmSettings, messages: ChatMsg[], maxTokens: number, h: StreamHandlers & { onRetry?: (n: number, e: LlmError) => void } = {}) {
  let attempt = 0;
  for (;;) {
    if (h.signal?.aborted) throw new LlmError('aborted', '已取消');
    try {
      return await callLlm(settings, messages, maxTokens, h);
    } catch (e) {
      const err = e instanceof LlmError ? e : new LlmError('network', String(e));
      if (!err.isTransient || attempt >= 2 || h.signal?.aborted) throw err;
      attempt++;
      h.onRetry?.(attempt, err);
      const wait = err.retryAfter ? err.retryAfter * 1000 : 1500 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, Math.min(wait, 20000)));
    }
  }
}

export interface ProxyStatus {
  first_token_timeout_s: number;
  total_timeout_s: number;
  scopes: Record<string, { models: string[]; default_model: string; daily_requests: number; daily_tokens: number; used_requests: number; used_tokens: number; per_minute: number }>;
}

export async function fetchProxyStatus(): Promise<ProxyStatus> {
  const r = await client.apiCall.invoke({ url: '/api/v1/llm/status', method: 'GET' });
  return (r as any).data;
}

/** 自定义接口逐项诊断 */
export async function testCustomConnection(p: CustomProvider): Promise<{ step: string; ok: boolean; detail: string }[]> {
  const steps: { step: string; ok: boolean; detail: string }[] = [];
  const base = p.baseUrl.replace(/\/+$/, '');
  try { new URL(base); steps.push({ step: 'Base URL 格式', ok: true, detail: base }); }
  catch { steps.push({ step: 'Base URL 格式', ok: false, detail: '不是合法 URL' }); return steps; }
  const deepseek = presetForBaseUrl(base) === 'deepseek';
  const local = isLocalEndpoint(base);
  if (!p.apiKey.trim()) steps.push({ step: 'API Key', ok: false, detail: deepseek ? '尚未填写 DeepSeek API Key：请到 platform.deepseek.com 创建后填入' : '尚未填写 API Key' });
  if (deepseek) steps.push({ step: '接口识别', ok: true, detail: 'DeepSeek 官方接口（OpenAI 兼容，浏览器可直连，无需 CORS 配置）' });
  if (local) {
    const notes = localEndpointNotes(base);
    notes.forEach((n, i) => steps.push({ step: `本机中转站须知 ${i + 1}`, ok: true, detail: n }));
  }
  let modelsRes: Response | null = null;
  try {
    modelsRes = await fetch(base + '/models', { headers: { Authorization: `Bearer ${p.apiKey}` } });
    steps.push({ step: '网络 / CORS 预检', ok: true, detail: `可访问（HTTP ${modelsRes.status}）` });
  } catch (e) {
    const hint = deepseek
      ? '浏览器无法访问 DeepSeek：请检查网络连通性、是否被代理/防火墙拦截，以及浏览器是否拦截了该请求。'
      : local
      ? '浏览器无法访问本机中转站。可能原因：① 中转站未运行或端口不对；② 未返回 CORS 头（Access-Control-Allow-Origin，并允许 Authorization 头）；③ 本地网络访问被拦截（Chrome 权限提示被拒绝，或预检缺少 Access-Control-Allow-Private-Network: true）；④ 混合内容被浏览器拦截（Safari 常见）。可在浏览器开发者工具 Console/Network 中查看具体原因。'
      : '浏览器无法访问：DNS/网络失败，或服务未返回 Access-Control-Allow-Origin 并允许 Authorization 头。';
    steps.push({ step: '网络 / CORS 预检', ok: false, detail: `${hint}${(e as Error).message}` });
    if (!deepseek) steps.push({ step: '中转站需返回的 CORS 响应头', ok: false, detail: `\n${corsHeadersHint()}` });
    return steps;
  }
  if (modelsRes.status === 401 || modelsRes.status === 403) {
    steps.push({ step: '鉴权', ok: false, detail: deepseek ? 'API Key 无效（401/403）：请在 platform.deepseek.com 的 API Keys 页面确认 Key 正确、未删除且有余额' : 'API Key 无效（401/403）' });
    return steps;
  }
  steps.push({ step: '鉴权', ok: true, detail: '通过' });
  if (modelsRes.ok) {
    try {
      const j = await modelsRes.json();
      const ids: string[] = (j.data || []).map((m: any) => m.id);
      const has = ids.length === 0 || ids.includes(p.model);
      steps.push({ step: '模型存在', ok: has, detail: has ? p.model : `列表中没有 ${p.model}` });
    } catch { steps.push({ step: '模型存在', ok: true, detail: '无法解析 /models，跳过' }); }
  }
  try {
    const r = await callCustom([{ role: 'user', content: '回复 OK' }], p, 16, {});
    steps.push({ step: '流式输出', ok: true, detail: `收到 ${r.content.length} 字符，usage ${r.usage ? '有' : '未返回'}` });
  } catch (e) {
    steps.push({ step: '流式输出', ok: false, detail: (e as Error).message });
  }
  return steps;
}

/** 费率表（USD / 1M tokens），仅含可确认的条目；缺失即显示未知 */
export const PRICE_TABLE: Record<string, { input: number; output: number } | undefined> = {};

export function estimateCost(model: string, usage: Usage | null): number | null {
  const p = PRICE_TABLE[model];
  if (!p || !usage?.prompt_tokens || usage.completion_tokens == null) return null;
  return (usage.prompt_tokens * p.input + usage.completion_tokens * p.output) / 1e6;
}
