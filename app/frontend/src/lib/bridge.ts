import type { DslResult, DslTest, PreviewTag } from './preview';

export type BridgeKind = 'build_ok' | 'build_error' | 'sandpack_error' | 'mounted' | 'runtime' | 'assertions';
export interface BridgeEvent { kind: BridgeKind; runId: string; sha: string; sessionId: string; data: any }

type Waiter = { pred: (e: BridgeEvent) => boolean; resolve: (e: BridgeEvent | null) => void; timer: number };

/**
 * 预览事件总线：所有来自 Sandpack 与注入 runner 的事件都带 runId + sha + sessionId。
 * 只有与当前期望 tag 完全一致的事件会被编排器消费，其余计为过期事件并丢弃。
 */
class PreviewBridge {
  expected: PreviewTag | null = null;
  staleCount = 0;
  private buffer: BridgeEvent[] = [];
  private waiters: Waiter[] = [];
  private staleListeners = new Set<(e: BridgeEvent) => void>();

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('message', (ev: MessageEvent) => {
        const d = ev.data;
        if (!d || d.source !== 'atoms-runner') return;
        this.emit({ kind: d.kind, runId: d.runId, sha: d.sha, sessionId: d.sessionId, data: d.data });
      });
    }
  }

  expect(tag: PreviewTag | null) {
    this.expected = tag;
    this.buffer = [];
  }

  onStale(fn: (e: BridgeEvent) => void) {
    this.staleListeners.add(fn);
    return () => this.staleListeners.delete(fn);
  }

  emit(e: BridgeEvent) {
    const x = this.expected;
    if (!x || e.sessionId !== x.sessionId || e.sha !== x.sha || e.runId !== x.runId) {
      if (x && e.runId !== 'view') {
        this.staleCount++;
        this.staleListeners.forEach((fn) => fn(e));
      }
      return;
    }
    this.buffer.push(e);
    for (const w of [...this.waiters]) {
      if (w.pred(e)) {
        clearTimeout(w.timer);
        this.waiters = this.waiters.filter((y) => y !== w);
        w.resolve(e);
      }
    }
  }

  wait(pred: (e: BridgeEvent) => boolean, ms: number): Promise<BridgeEvent | null> {
    const hit = this.buffer.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => {
      const w: Waiter = { pred, resolve, timer: 0 };
      w.timer = window.setTimeout(() => {
        this.waiters = this.waiters.filter((y) => y !== w);
        resolve(null);
      }, ms);
      this.waiters.push(w);
    });
  }

  cancelAll() {
    for (const w of this.waiters) { clearTimeout(w.timer); w.resolve(null); }
    this.waiters = [];
  }

  /** 向当前会话 iframe 发送测试；runner 自己按 sessionId 过滤 */
  async runTests(tag: PreviewTag, tests: DslTest[], ms: number): Promise<DslResult[] | null> {
    this.buffer = this.buffer.filter((e) => e.kind !== 'assertions');
    document.querySelectorAll('iframe').forEach((f) => {
      try { f.contentWindow?.postMessage({ source: 'atoms-host', kind: 'run-tests', sessionId: tag.sessionId, tests }, '*'); } catch { /* ignore */ }
    });
    const ev = await this.wait((e) => e.kind === 'assertions', ms);
    return ev ? (ev.data as DslResult[]) : null;
  }
}

export const bridge = new PreviewBridge();

type SelectionMessage =
  | { kind: 'ready' }
  | { kind: 'picked'; request: string; id: string | null };

export function selectionMessage(event: MessageEvent, frame: Window | null, tag: PreviewTag): SelectionMessage | null {
  const d = event.data;
  if (!frame || event.source !== frame || d?.source !== 'atoms-selection'
    || d.runId !== tag.runId || d.sha !== tag.sha || d.sessionId !== tag.sessionId) return null;
  if (d.kind === 'ready') return { kind: 'ready' };
  if (d.kind === 'picked' && typeof d.request === 'string' && (d.id === null || typeof d.id === 'string')) {
    return { kind: 'picked', request: d.request, id: d.id };
  }
  return null;
}

export function setSelectionMode(frame: Window, tag: PreviewTag, request: string | null) {
  frame.postMessage({ source: 'atoms-host', kind: 'selection-mode', ...tag, request }, '*');
}
