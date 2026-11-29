/**
 * 多标签页并发控制：Web Locks 按项目加独占锁，拿不到锁的标签页进入只读，
 * 并排队等待；持有者释放后自动升级为可写。不支持 Web Locks 时降级为 localStorage 租约锁。
 */
const TAB_ID = Math.random().toString(36).slice(2);
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('atoms-demo') : null;

export interface LockHandle { release: () => void }

export function broadcast(msg: { type: string; projectId?: string }) {
  try { channel?.postMessage({ ...msg, tab: TAB_ID }); } catch { /* ignore */ }
}
export function onBroadcast(fn: (msg: any) => void) {
  if (!channel) return () => {};
  const h = (e: MessageEvent) => { if (e.data?.tab !== TAB_ID) fn(e.data); };
  channel.addEventListener('message', h);
  return () => channel.removeEventListener('message', h);
}

/**
 * onState(true) 表示本标签页可写；onState(false) 表示只读（其他标签页持有锁）。
 */
export function acquireProjectLock(projectId: string, onState: (writable: boolean) => void): LockHandle {
  const name = `atoms-project-${projectId}`;
  let released = false;
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((r) => { releaseHold = r; });

  const locks = (navigator as any).locks;
  if (locks?.request) {
    locks.request(name, { ifAvailable: true }, async (lock: unknown) => {
      if (released) return;
      if (lock) { onState(true); await hold; return; }
      onState(false);
      broadcast({ type: 'lock-contended', projectId });
      // 排队等待持有者释放
      locks.request(name, async () => {
        if (released) return;
        onState(true);
        await hold;
      });
    });
    return { release: () => { released = true; releaseHold(); } };
  }

  // 降级：localStorage 租约锁（心跳 3s，超时 10s）
  const key = `atoms-lease-${projectId}`;
  const tryTake = () => {
    try {
      const cur = JSON.parse(localStorage.getItem(key) || 'null');
      if (!cur || cur.tab === TAB_ID || Date.now() - cur.at > 10000) {
        localStorage.setItem(key, JSON.stringify({ tab: TAB_ID, at: Date.now() }));
        return true;
      }
    } catch { return true; }
    return false;
  };
  let writable = tryTake();
  onState(writable);
  const timer = window.setInterval(() => {
    const now = tryTake();
    if (now !== writable) { writable = now; onState(now); }
  }, 3000);
  return {
    release: () => {
      released = true;
      clearInterval(timer);
      try {
        const cur = JSON.parse(localStorage.getItem(key) || 'null');
        if (cur?.tab === TAB_ID) localStorage.removeItem(key);
      } catch { /* ignore */ }
    },
  };
}
