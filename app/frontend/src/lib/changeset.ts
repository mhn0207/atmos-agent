import { ALLOWED_PATH_RULES, DEPENDENCY_WHITELIST, PLATFORM_FILES } from './capabilities';
import type { FileMap, FileOp } from './gitws';

/**
 * ChangeSet 协议：
 * <file op="create|update|delete" path="/src/App.tsx">完整文件内容</file>
 * <summary>本次变更说明</summary>
 * 只有闭合的块才进入暂存；整体校验通过后才允许写入 Git。
 */
export interface ParsedChangeSet { ops: FileOp[]; summary: string; openBlock: string | null }

const BLOCK_RE = /<file\s+op="(create|update|delete)"\s+path="([^"]+)"\s*(?:\/>|>([\s\S]*?)<\/file>)/g;

function stripFence(s: string) {
  const t = s.replace(/^\n+/, '').replace(/\s+$/, '');
  const m = t.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  return (m ? m[1] : t) + '\n';
}

export function parseChangeSet(text: string): ParsedChangeSet {
  const ops: FileOp[] = [];
  let m: RegExpExecArray | null;
  BLOCK_RE.lastIndex = 0;
  let lastEnd = 0;
  while ((m = BLOCK_RE.exec(text))) {
    const op = m[1] as FileOp['op'];
    const path = m[2].startsWith('/') ? m[2] : '/' + m[2];
    ops.push(op === 'delete' ? { op, path } : { op, path, content: stripFence(m[3] ?? '') });
    lastEnd = BLOCK_RE.lastIndex;
  }
  const rest = text.slice(lastEnd);
  const open = rest.match(/<file\s+op="[a-z]+"\s+path="([^"]+)"[^>]*>/);
  const summary = (text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] || '').trim();
  return { ops, summary, openBlock: open && !rest.includes('</file>') ? open[1] : null };
}

/** 流式期间：返回正在写入的文件路径与已闭合文件列表，仅用于界面展示 */
export function streamingView(text: string) {
  const p = parseChangeSet(text);
  return { closed: p.ops.map((o) => `${o.op} ${o.path}`), writing: p.openBlock };
}

export function validateChangeSet(base: FileMap, ops: FileOp[], next: FileMap): string[] {
  const errors: string[] = [];
  if (ops.length === 0) errors.push('没有解析到任何 <file> 块');
  const seen = new Set<string>();
  for (const o of ops) {
    if (seen.has(o.path)) errors.push(`${o.path} 在同一 ChangeSet 中出现多次`);
    seen.add(o.path);
    if (PLATFORM_FILES.includes(o.path)) { errors.push(`${o.path} 是平台只读文件，不能修改`); continue; }
    if (!ALLOWED_PATH_RULES.some((r) => r.pattern.test(o.path))) errors.push(`路径不在模板白名单内：${o.path}`);
    if (o.op === 'create' && o.path in base) errors.push(`create 的文件已存在：${o.path}（应使用 update）`);
    if ((o.op === 'update' || o.op === 'delete') && !(o.path in base)) errors.push(`${o.op} 的文件不存在：${o.path}（应使用 create）`);
    if (o.op !== 'delete' && !o.content?.trim()) errors.push(`${o.path} 内容为空`);
  }
  for (const req of ['/package.json', '/src/main.tsx', '/src/App.tsx']) if (!(req in next)) errors.push(`缺少必需文件 ${req}`);
  const declared = new Set<string>();
  if (next['/package.json']) {
    try {
      const pkg = JSON.parse(next['/package.json']);
      Object.keys(pkg.dependencies || {}).forEach((d) => declared.add(d));
      for (const dep of Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) })) {
        if (!(dep in DEPENDENCY_WHITELIST) && !['typescript', 'react-scripts', '@types/react', '@types/react-dom'].includes(dep)) errors.push(`依赖不在白名单：${dep}`);
      }
    } catch { errors.push('/package.json 不是合法 JSON'); }
  }
  for (const [path, content] of Object.entries(next)) {
    if (!/\.(tsx?|jsx?)$/.test(path)) continue;
    const imports = [...content.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g)].map((x) => x[1] || x[2]);
    for (const imp of imports) {
      if (imp.startsWith('.') || imp.startsWith('/')) {
        if (!resolveLocal(path, imp, next)) errors.push(`${path} 引用了不存在的本地文件 ${imp}`);
      } else {
        const pkg = imp.startsWith('@') ? imp.split('/').slice(0, 2).join('/') : imp.split('/')[0];
        if (!(pkg in DEPENDENCY_WHITELIST)) errors.push(`${path} 引用了白名单外的包 ${pkg}`);
        else if (!['react', 'react-dom'].includes(pkg) && !declared.has(pkg)) errors.push(`${path} 引用了 ${pkg}，但 /package.json 的 dependencies 中没有声明`);
      }
    }
  }
  return errors;
}

function resolveLocal(from: string, imp: string, files: FileMap) {
  const baseDir = from.split('/').slice(0, -1);
  const parts = imp.startsWith('/') ? [] : [...baseDir];
  for (const seg of imp.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  const p = '/' + parts.filter(Boolean).join('/');
  return [p, p + '.ts', p + '.tsx', p + '.css', p + '.json', p + '/index.ts', p + '/index.tsx'].some((c) => c in files);
}
