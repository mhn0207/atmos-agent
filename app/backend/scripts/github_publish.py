#!/usr/bin/env python3
"""把本地 Git 仓库的 main 分支发布到已有的 GitHub 仓库（可重复执行）。

用法：
    GITHUB_TOKEN=*** python app/backend/scripts/github_publish.py \
        [--repo-url https://github.com/mhn0207/atmos-agent.git] [--branch main] \
        [--include-worktree] [--with-tags] [--dry-run]

流程：
1. 平台把工作区的 .git 以只读方式挂载，所以脚本先把本地仓库克隆到可写的临时目录，
   并复制已有的 LFS 对象。
2. 加 --include-worktree 时，把工作区里尚未提交、且未被 .gitignore 排除的改动同步到
   临时克隆，再生成一个提交。
3. 拉取远端分支：远端领先、或与本地没有共同祖先（例如 GitHub 上只有 LICENSE 的
   Initial commit）时，用 --allow-unrelated-histories 合并，保留远端文件；
   有冲突就中止，不会强推。
4. 只推送指定分支，默认不推任何 tag。平台自动生成的 v1/v2 等 tag 与 Release V1 无关。
   只有加 --with-tags 才会推送 release-* tag。

凭证：只从环境变量 GITHUB_TOKEN 读取，通过临时 GIT_ASKPASS 提供给 git，不会写进 remote
配置或 URL，所有输出都会脱敏。--dry-run 不需要 Token：完成克隆、同步和合并后，只打印
将要推送的内容。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_REPO_URL = "https://github.com/mhn0207/atmos-agent.git"
API = "https://api.github.com"


class PublishError(RuntimeError):
    pass


class Publisher:
    def __init__(self, token: str, workdir: Path) -> None:
        self.token = token
        self.askpass = workdir / "askpass.sh"
        self.askpass.write_text(
            '#!/bin/sh\ncase "$1" in\n  Username*) echo x-access-token ;;\n'
            '  *) printf "%s" "$ATOMS_GH_TOKEN" ;;\nesac\n'
        )
        self.askpass.chmod(stat.S_IRWXU)

    def mask(self, text: str) -> str:
        return text.replace(self.token, "***") if self.token else text

    def env(self) -> dict:
        env = {k: v for k, v in os.environ.items() if k != "GITHUB_TOKEN"}
        env.update(
            GIT_ASKPASS=str(self.askpass),
            GIT_TERMINAL_PROMPT="0",
            GIT_LFS_SKIP_SMUDGE="1",
            ATOMS_GH_TOKEN=self.token,
        )
        return env

    def git(self, args: list[str], cwd: Path, check: bool = True) -> str:
        proc = subprocess.run(
            ["git", "-c", "credential.helper=", *args],
            cwd=cwd, env=self.env(), capture_output=True, text=True, check=False,
        )
        out = self.mask((proc.stdout or "") + (proc.stderr or "")).strip()
        if check and proc.returncode != 0:
            raise PublishError(f"git {' '.join(args)} 失败：{out}")
        return out

    def api(self, path: str) -> tuple[int, dict]:
        req = urllib.request.Request(
            f"{API}{path}",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/vnd.github+json",
                "User-Agent": "atoms-demo-publisher",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status, json.loads(resp.read().decode() or "{}")
        except urllib.error.HTTPError as exc:
            try:
                return exc.code, json.loads(exc.read().decode() or "{}")
            except json.JSONDecodeError:
                return exc.code, {}
        except urllib.error.URLError as exc:
            raise PublishError(f"无法连接 GitHub API：{exc.reason}") from exc


def parse_repo(url: str) -> tuple[str, str]:
    match = re.match(r"^https://github\.com/([^/]+)/([^/]+?)(?:\.git)?/?$", url)
    if not match:
        raise PublishError(f"仅支持 https://github.com/<owner>/<repo>(.git) 形式的地址：{url}")
    return match.group(1), match.group(2)


def check_access(pub: Publisher, owner: str, name: str) -> None:
    status, repo = pub.api(f"/repos/{owner}/{name}")
    if status == 404:
        raise PublishError(f"仓库 {owner}/{name} 不存在，或 Token 无权访问（脚本不会新建仓库）。")
    if status != 200:
        raise PublishError(f"查询仓库失败（HTTP {status}）：{repo.get('message', '')}")
    perms = repo.get("permissions") or {}
    if perms and not perms.get("push"):
        raise PublishError(f"Token 对 {owner}/{name} 没有写权限（需要 Contents: Read and write）。")
    print(f"目标仓库：{repo['html_url']}（{'私有' if repo.get('private') else '公开'}）")


def clone_local(pub: Publisher, repo_root: Path, branch: str, work: Path) -> None:
    pub.git(["clone", "-q", "--no-hardlinks", "--branch", branch, str(repo_root), str(work)], repo_root)
    src_git = Path(pub.git(["rev-parse", "--absolute-git-dir"], repo_root))
    if (src_git / "lfs" / "objects").is_dir():
        shutil.copytree(src_git / "lfs" / "objects", work / ".git" / "lfs" / "objects", dirs_exist_ok=True)
    for key in ("user.name", "user.email"):
        value = pub.git(["config", key], repo_root, check=False) or "Atoms Publisher"
        pub.git(["config", key, value if key == "user.name" or "@" in value else "publisher@atoms.dev"], work)


def sync_worktree(pub: Publisher, repo_root: Path, work: Path) -> bool:
    """Mirror uncommitted, non-ignored workspace changes into the temp clone."""
    listed = pub.git(["ls-files", "-co", "--exclude-standard", "-z"], repo_root)
    wanted = {p for p in listed.split("\0") if p and (repo_root / p).is_file()}
    tracked = {p for p in pub.git(["ls-files", "-z"], work).split("\0") if p}
    for rel in tracked - wanted:
        pub.git(["rm", "-q", "--cached", "--", rel], work)
        (work / rel).unlink(missing_ok=True)
    for rel in wanted:
        dst = work / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(repo_root / rel, dst)
    pub.git(["add", "-A"], work)
    if not pub.git(["status", "--porcelain"], work):
        return False
    pub.git(["commit", "-q", "-m", "chore: 同步工作区未提交的改动"], work)
    return True


def merge_remote(pub: Publisher, work: Path, url: str, branch: str) -> str:
    heads = pub.git(["ls-remote", "--heads", url, branch], work)
    if not heads:
        return "远端没有该分支，直接推送。"
    pub.git(["fetch", "-q", "--no-tags", url, f"refs/heads/{branch}:refs/remotes/target/{branch}"], work)
    remote_ref = f"refs/remotes/target/{branch}"
    if subprocess.run(["git", "merge-base", "--is-ancestor", remote_ref, "HEAD"], cwd=work).returncode == 0:
        return "远端分支已包含在本地历史中，按快进方式推送。"
    proc = subprocess.run(
        ["git", "merge", "--no-edit", "--allow-unrelated-histories", "-m",
         f"chore: 合并远端 {branch}（保留远端已有文件）", remote_ref],
        cwd=work, env=pub.env(), capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        subprocess.run(["git", "merge", "--abort"], cwd=work, check=False)
        raise PublishError("与远端合并冲突，已中止；请先手动处理远端提交，脚本不会强推。\n"
                           + pub.mask(proc.stdout + proc.stderr)[:600])
    return "远端有本地没有的提交，已合并（--allow-unrelated-histories）。"


def main() -> int:
    parser = argparse.ArgumentParser(description="把 main 推送到已有 GitHub 仓库（默认不推 tag）")
    parser.add_argument("--repo-url", default=None, help=f"目标仓库 HTTPS 地址，默认 {DEFAULT_REPO_URL}")
    parser.add_argument("--owner", default=None, help="与 --name 一起使用，代替 --repo-url")
    parser.add_argument("--name", default=None)
    parser.add_argument("--branch", default="main")
    parser.add_argument("--repo-root", default=None, help="本地仓库根目录，默认自动识别")
    parser.add_argument("--include-worktree", action="store_true", help="同步工作区中尚未提交的改动")
    parser.add_argument("--with-tags", action="store_true", help="同时推送 release-* tag（默认不推任何 tag）")
    parser.add_argument("--dry-run", action="store_true", help="只准备和合并，不推送；不需要 Token")
    args = parser.parse_args()

    if args.owner and args.name:
        url = f"https://github.com/{args.owner}/{args.name}.git"
    else:
        url = args.repo_url or DEFAULT_REPO_URL
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if not token and not args.dry_run:
        print("未读取到环境变量 GITHUB_TOKEN：请先在 Atoms Cloud > Keys 中配置（需有目标仓库的"
              " Contents 写权限），或加 --dry-run 预演。", file=sys.stderr)
        return 2

    with tempfile.TemporaryDirectory(prefix="atoms-publish-") as tmp:
        pub = Publisher(token, Path(tmp))
        try:
            owner, name = parse_repo(url)
            start = Path(args.repo_root or Path(__file__).resolve().parent)
            repo_root = Path(pub.git(["rev-parse", "--show-toplevel"], start))
            if token:
                check_access(pub, owner, name)
            work = Path(tmp) / "work"
            clone_local(pub, repo_root, args.branch, work)
            print(f"本地 {args.branch}：{pub.git(['log', '-1', '--format=%h %s'], work)}")
            dirty = pub.git(["status", "--porcelain"], repo_root)
            if args.include_worktree:
                if sync_worktree(pub, repo_root, work):
                    print("已把工作区未提交的改动同步为一个新提交。")
            elif dirty:
                print("提示：工作区有未提交的改动，本次不会推送（如需推送请加 --include-worktree）：\n" + dirty)
            print(merge_remote(pub, work, url, args.branch))
            sha = pub.git(["rev-parse", "HEAD"], work)
            print("待推送提交：\n" + pub.git(["log", "--oneline", "-8"], work))
            if args.dry_run:
                print(f"dry-run：将推送 {sha[:12]} 到 {url} 的 {args.branch}，未执行推送。")
                return 0
            refspecs = [f"HEAD:refs/heads/{args.branch}"]
            if args.with_tags:
                tags = [t for t in pub.git(["tag", "-l", "release-*"], work).split() if t]
                refspecs += [f"refs/tags/{t}:refs/tags/{t}" for t in tags]
            print(pub.git(["push", "--no-follow-tags", url, *refspecs], work) or "推送完成。")
            remote = pub.git(["ls-remote", url, f"refs/heads/{args.branch}"], work).split()
            print(f"完成：{url} {args.branch} = {remote[0] if remote else sha}")
            return 0
        except PublishError as exc:
            print(pub.mask(str(exc)), file=sys.stderr)
            return 1


if __name__ == "__main__":
    sys.exit(main())
