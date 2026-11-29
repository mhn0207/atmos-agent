export type PreviewStorage = 'memory' | 'legacy' | { projectId: string };

/** Install before the generated application loads. Legacy main previews retain their original storage. */
export function previewStorageSource(mode: PreviewStorage) {
  if (mode === 'legacy') return '';
  const prefix = mode === 'memory' ? '' : `atoms-preview:${mode.projectId}:`;
  return `
const storagePrefix = ${JSON.stringify(prefix)};
function installPreviewStorage(name: 'localStorage' | 'sessionStorage') {
  const memory = new Map<string, string>();
  let backing: Storage | undefined;
  if (storagePrefix) {
    try { backing = window[name]; } catch { /* storage is restricted */ }
  }
  const keys = () => backing
    ? Array.from({ length: backing.length }, (_, i) => backing.key(i))
        .filter((key): key is string => !!key?.startsWith(storagePrefix))
        .map((key) => key.slice(storagePrefix.length))
    : [...memory.keys()];
  const methods = {
    get length() { return keys().length; },
    key(index: number) { return keys()[Number(index) >>> 0] ?? null; },
    getItem(key: string) {
      return backing ? backing.getItem(storagePrefix + String(key)) : memory.get(String(key)) ?? null;
    },
    setItem(key: string, value: string) {
      if (backing) backing.setItem(storagePrefix + String(key), String(value));
      else memory.set(String(key), String(value));
    },
    removeItem(key: string) {
      if (backing) backing.removeItem(storagePrefix + String(key));
      else memory.delete(String(key));
    },
    clear() {
      for (const key of keys()) methods.removeItem(key);
    },
  };
  // Storage supports both methods and named-property access.
  const storage = new Proxy(methods, {
    get(target, key, receiver) {
      if (typeof key === 'string' && !(key in target)) return methods.getItem(key) ?? undefined;
      return Reflect.get(target, key, receiver);
    },
    set(target, key, value) {
      if (typeof key !== 'string') return Reflect.set(target, key, value);
      methods.setItem(key, value);
      return true;
    },
    deleteProperty(target, key) {
      if (typeof key !== 'string' || key in target) return Reflect.deleteProperty(target, key);
      methods.removeItem(key);
      return true;
    },
    has(target, key) {
      return Reflect.has(target, key) || (typeof key === 'string' && methods.getItem(key) !== null);
    },
    ownKeys(target) {
      return [...keys().filter((key) => !(key in target)), ...Object.getOwnPropertySymbols(target)];
    },
    getOwnPropertyDescriptor(target, key) {
      if (typeof key === 'string' && !(key in target)) {
        const value = methods.getItem(key);
        if (value !== null) return { value, writable: true, enumerable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  Object.defineProperty(window, name, { configurable: true, value: storage });
}
installPreviewStorage('localStorage');
installPreviewStorage('sessionStorage');
`;
}
