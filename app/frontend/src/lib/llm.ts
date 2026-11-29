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
}

export interface CustomProvider { baseUrl: string; apiKey: string; model: string }
export interface LlmSettings { provider: 'builtin' | 'custom'; builtinModel: string; custom: CustomProvider }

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
  try {
    while (true) {
      if (signal?.aborted) throw new LlmError('aborted', '已取消');
      const { done, value } = await reader.read();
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
    reader.releaseLock();
  }
}

async function callBuiltin(messages: ChatMsg[], model: string, maxTokens: number, h: StreamHandlers, route: 'chat' | 'app-chat'): Promise<CallResult> {
  const started = performance.now();
  let res: Response;
  try {
    res = (await client.apiCall.invoke({
      url: `/api/v1/llm/${route}`,
      method: 'POST',
      data: { messages, model, max_tokens: maxTokens },
      options: { responseType: 'stream' },
    })) as unknown as Response;
  } catch (e) {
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
    else if (ev.type === 'error') throw new LlmError(ev.code || 'server', ev.message);
    else if (ev.type === 'done') { out.finishReason = ev.finish_reason; out.upstreamModel = ev.upstream_model || null; }
  }
  out.durationMs = Math.round(performance.now() - started);
  if (!out.content) throw new LlmError('server', '模型返回空内容');
  return out;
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
    throw new LlmError('network', `请求失败（可能是网络或 CORS 不允许）：${(e as Error).message}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new LlmError(codeFromStatus(res.status), `HTTP ${res.status}：${text.slice(0, 200)}`, Number(res.headers.get('Retry-After')) || undefined);
  }
  const out: CallResult = { content: '', reasoning: '', usage: null, usageSource: 'unknown', requestId: res.headers.get('x-request-id') || '', model: p.model, ttftMs: null, durationMs: 0 };
  for await (const data of readSse(res, h.signal)) {
    if (!data || data === '[DONE]') continue;
    let ev: any;
    try { ev = JSON.parse(data); } catch { continue; }
    if (ev.id && !out.requestId) out.requestId = ev.id;
    if (ev.model) out.upstreamModel = ev.model;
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
  if (!out.content) throw new LlmError('server', '模型返回空内容（接口可能不支持流式）');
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
  let modelsRes: Response | null = null;
  try {
    modelsRes = await fetch(base + '/models', { headers: { Authorization: `Bearer ${p.apiKey}` } });
    steps.push({ step: '网络 / CORS 预检', ok: true, detail: `可访问（HTTP ${modelsRes.status}）` });
  } catch (e) {
    steps.push({ step: '网络 / CORS 预检', ok: false, detail: `浏览器无法访问：DNS/网络失败，或服务未返回 Access-Control-Allow-Origin 并允许 Authorization 头。${(e as Error).message}` });
    return steps;
  }
  if (modelsRes.status === 401 || modelsRes.status === 403) { steps.push({ step: '鉴权', ok: false, detail: 'API Key 无效（401/403）' }); return steps; }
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
