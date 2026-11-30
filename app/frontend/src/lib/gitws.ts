import FS from '@isomorphic-git/lightning-fs';
import git from 'isomorphic-git';
import { Buffer } from 'buffer';

(globalThis as any).Buffer = (globalThis as any).Buffer || Buffer;

export type FileMap = Record<string, string>;
export interface FileOp { op: 'create' | 'update' | 'delete'; path: string; content?: string }

const AUTHOR = { name: 'Atoms Demo Agent', email: 'agent@atoms.demo' };
const fsCache = new Map<string, FS>();

function fsFor(projectId: string) {
  let f = fsCache.get(projectId);
  if (!f) { f = new FS(`atoms-${projectId}`); fsCache.set(projectId, f); }
  return f;
}
const DIR = '/repo';

export class GitWorkspace {
  fs: FS;
  pfs: any;
  constructor(public projectId: string) {
    this.fs = fsFor(projectId);
    this.pfs = this.fs.promises;
  }

  private async mkdirp(dir: string) {
    const parts = dir.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      try { await this.pfs.mkdir(cur); } catch { /* exists */ }
    }
  }

  async init() {
    try { await this.pfs.stat(DIR + '/.git'); return; } catch { /* new */ }
    await this.mkdirp(DIR);
    await git.init({ fs: this.fs, dir: DIR, defaultBranch: 'main' });
  }

  async hasCommits() {
    try { await git.resolveRef({ fs: this.fs, dir: DIR, ref: 'main' }); return true; } catch { return false; }
  }

  async readTree(ref: string): Promise<FileMap> {
    const oid = await git.resolveRef({ fs: this.fs, dir: DIR, ref });
    const out: FileMap = {};
    await git.walk({
      fs: this.fs, dir: DIR, trees: [git.TREE({ ref: oid })],
      map: async (filepath, [entry]) => {
        if (!entry || filepath === '.') return;
        if ((await entry.type()) === 'blob') {
          const c = await entry.content();
          out['/' + filepath] = c ? new TextDecoder().decode(c) : '';
        }
        return true;
      },
    });
    return out;
  }

  private async clearWorktree() {
    const files = await git.listFiles({ fs: this.fs, dir: DIR });
    for (const f of files) {
      try { await this.pfs.unlink(`${DIR}/${f}`); } catch { /* */ }
      await git.remove({ fs: this.fs, dir: DIR, filepath: f });
    }
  }

  /** 以完整快照提交到分支：baseRef 为 null 时创建孤立首提交 */
  async commitSnapshot(branch: string, baseRef: string | null, files: FileMap, message: string): Promise<string> {
    await this.init();
    let parent: string[] = [];
    if (baseRef) parent = [await git.resolveRef({ fs: this.fs, dir: DIR, ref: baseRef })];
    await this.clearWorktree();
    for (const [p, content] of Object.entries(files)) {
      const rel = p.replace(/^\/+/, '');
      const dir = rel.split('/').slice(0, -1).join('/');
      if (dir) await this.mkdirp(`${DIR}/${dir}`);
      await this.pfs.writeFile(`${DIR}/${rel}`, content, 'utf8');
      await git.add({ fs: this.fs, dir: DIR, filepath: rel });
    }
    const sha = await git.commit({ fs: this.fs, dir: DIR, message, author: AUTHOR, parent, ref: `refs/heads/${branch}` });
    return sha;
  }

  async applyChangeSet(branch: string, baseRef: string | null, ops: FileOp[], message: string) {
    const base = baseRef ? await this.readTree(baseRef) : {};
    const next = applyOps(base, ops);
    return { sha: await this.commitSnapshot(branch, baseRef, next, message), files: next };
  }

  async resolve(ref: string) { return git.resolveRef({ fs: this.fs, dir: DIR, ref }); }
  async flush() { await this.pfs.flush(); }

  async setBranch(branch: string, sha: string) {
    await git.writeRef({ fs: this.fs, dir: DIR, ref: `refs/heads/${branch}`, value: sha, force: true });
  }
  async deleteBranch(branch: string) {
    try { await git.deleteBranch({ fs: this.fs, dir: DIR, ref: branch }); } catch { /* */ }
  }
  /** fast-forward main 到候选提交，需保证 main 是其祖先 */
  async fastForwardMain(sha: string) {
    const hasMain = await this.hasCommits();
    if (hasMain) {
      const main = await this.resolve('main');
      const ok = main === sha || (await git.isDescendent({ fs: this.fs, dir: DIR, oid: sha, ancestor: main, depth: -1 }));
      if (!ok) throw new Error('main 不是候选提交的祖先，拒绝非快进合并');
    }
    await this.setBranch('main', sha);
  }
  async tag(name: string, sha: string) {
    await git.tag({ fs: this.fs, dir: DIR, ref: name, object: sha, force: true });
  }
  async listBranches() { await this.init(); return git.listBranches({ fs: this.fs, dir: DIR }); }
  async listTags() { await this.init(); return git.listTags({ fs: this.fs, dir: DIR }); }

  async log(ref: string, depth = 50) {
    try { return await git.log({ fs: this.fs, dir: DIR, ref, depth }); } catch { return []; }
  }

  /** 所有分支的提交合集，按时间倒序 */
  async allCommits() {
    const branches = await this.listBranches();
    const seen = new Map<string, { oid: string; message: string; time: number; parents: string[]; branches: string[] }>();
    for (const b of branches) {
      for (const c of await this.log(b, 100)) {
        const e = seen.get(c.oid) || { oid: c.oid, message: c.commit.message.trim(), time: c.commit.author.timestamp, parents: c.commit.parent, branches: [] };
        if (c.oid === (await this.resolve(b))) e.branches.push(b);
        seen.set(c.oid, e);
      }
    }
    return [...seen.values()].sort((a, b) => b.time - a.time);
  }

  async tagMap(): Promise<Record<string, string[]>> {
    const m: Record<string, string[]> = {};
    for (const t of await this.listTags()) {
      const oid = await this.resolve(t);
      (m[oid] ||= []).push(t);
    }
    return m;
  }

  /** 恢复：在 main 上以目标版本快照新建 revert 提交，不改写历史 */
  async restoreMainTo(sha: string, message: string) {
    const files = await this.readTree(sha);
    return this.commitSnapshot('main', 'main', files, message);
  }
}

export function applyOps(base: FileMap, ops: FileOp[]): FileMap {
  const next = { ...base };
  for (const o of ops) {
    if (o.op === 'delete') delete next[o.path];
    else next[o.path] = o.content ?? '';
  }
  return next;
}

export interface DiffEntry { path: string; status: 'added' | 'modified' | 'deleted'; before: string; after: string }
export function diffMaps(a: FileMap, b: FileMap): DiffEntry[] {
  const paths = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out: DiffEntry[] = [];
  for (const p of [...paths].sort()) {
    if (!(p in a)) out.push({ path: p, status: 'added', before: '', after: b[p] });
    else if (!(p in b)) out.push({ path: p, status: 'deleted', before: a[p], after: '' });
    else if (a[p] !== b[p]) out.push({ path: p, status: 'modified', before: a[p], after: b[p] });
  }
  return out;
}

export const appFiles = (m: FileMap) => Object.fromEntries(Object.entries(m).filter(([p]) => !p.startsWith('/.atoms/')));
