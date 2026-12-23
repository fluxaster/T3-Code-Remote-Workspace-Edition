"""Deploy compiled t3-remote-host runtime bundle to a Linux server over SSH.

Configuration priority (highest to lowest):
  1. CLI flags: --ssh-target, --jump-host, --remote-dir
  2. Environment variables: T3_RW_DEPLOY_SSH, T3_RW_DEPLOY_JUMP, T3_RW_REMOTE_DIR
  3. Gitignored local config file: .deploy.local.json
     Example: {"sshArgs": ["-J", "bastion", "user@host"], "remoteDir": "/opt/t3-remote-host"}

Safety:
  - Never overwrites /etc/systemd/system/t3-remote-host.service unless --service-file is explicitly passed.
  - Never uploads local ~/.codex/auth.json unless --sync-codex-auth is explicitly passed.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
LOCAL_CONFIG = ROOT / ".deploy.local.json"


def load_local_config() -> dict:
    if not LOCAL_CONFIG.exists():
        return {}
    return json.loads(LOCAL_CONFIG.read_text(encoding="utf-8"))


def build_ssh_base(args: argparse.Namespace, cfg: dict) -> list[str]:
    base = ["ssh", "-o", "ConnectTimeout=15"]
    if args.ssh_target:
        if args.jump_host:
            base.extend(["-J", args.jump_host])
        base.append(args.ssh_target)
        return base

    env_target = os.environ.get("T3_RW_DEPLOY_SSH", "").strip()
    if env_target:
        env_jump = os.environ.get("T3_RW_DEPLOY_JUMP", "").strip()
        if env_jump:
            base.extend(["-J", env_jump])
        base.extend(shlex.split(env_target))
        return base

    cfg_args = cfg.get("sshArgs")
    if isinstance(cfg_args, list) and cfg_args:
        base.extend(str(item) for item in cfg_args)
        return base

    raise SystemExit(
        "Missing SSH target. Pass --ssh-target <user@host>, set T3_RW_DEPLOY_SSH, "
        "or create a gitignored .deploy.local.json with {\"sshArgs\": [\"user@host\"]}."
    )


def run_ssh(ssh_base: list[str], cmd: str, stdin_bytes: bytes | None = None) -> str:
    res = subprocess.run(
        [*ssh_base, cmd],
        input=stdin_bytes,
        capture_output=True,
        check=False,
    )
    out = res.stdout.decode("utf-8", errors="replace")
    err = res.stderr.decode("utf-8", errors="replace")
    if res.returncode != 0:
        raise RuntimeError(f"SSH failed ({res.returncode}): {cmd}\nSTDOUT:\n{out}\nSTDERR:\n{err}")
    return out


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Deploy t3-remote-host bundle over SSH")
    parser.add_argument("--ssh-target", help="SSH destination (e.g. root@203.0.113.10 or SSH alias)")
    parser.add_argument("--jump-host", help="Optional ProxyJump host (-J)")
    parser.add_argument("--remote-dir", help="Remote install directory (default: /opt/t3-remote-host)")
    parser.add_argument(
        "--service-file",
        help="Optional path to a systemd unit file to install as /etc/systemd/system/t3-remote-host.service",
    )
    parser.add_argument(
        "--sync-codex-auth",
        action="store_true",
        help="Upload local ~/.codex/auth.json (0600) to <remote-dir>/auth/codex/auth.json",
    )
    parser.add_argument(
        "--skip-npm-install",
        action="store_true",
        help="Skip npm install check on remote host (fast code-only update)",
    )
    parser.add_argument(
        "--restart",
        action="store_true",
        help="Restart t3-remote-host.service after deploying",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    cfg = load_local_config()
    ssh_base = build_ssh_base(args, cfg)
    remote_dir = (
        args.remote_dir
        or os.environ.get("T3_RW_REMOTE_DIR", "").strip()
        or str(cfg.get("remoteDir", "/opt/t3-remote-host"))
    )

    if not DIST.exists():
        raise RuntimeError("dist/ missing; run `npm run build` first")

    host_pkg = {
        "name": "t3-remote-host-runtime",
        "version": "0.1.17-remote.13",
        "private": True,
        "type": "module",
        "dependencies": {
            "ws": "8.18.0",
            "@openai/codex": "0.179.0",
            "@anthropic-ai/claude-code": "^2.1.0",
        },
    }

    with tempfile.TemporaryDirectory() as td:
        tar_path = Path(td) / "host-bundle.tar.gz"
        pkg_path = Path(td) / "package.json"
        pkg_path.write_text(json.dumps(host_pkg, indent=2) + "\n", encoding="utf-8")

        with tarfile.open(tar_path, "w:gz") as tf:
            tf.add(pkg_path, arcname="package.json")
            for p in DIST.rglob("*"):
                if p.is_file() and not p.name.endswith(".map"):
                    tf.add(p, arcname="dist/" + p.relative_to(DIST).as_posix())

        bundle_bytes = tar_path.read_bytes()
        print(f"Bundle size: {len(bundle_bytes) / 1024:.1f} KB")

    q_dir = shlex.quote(remote_dir)
    run_ssh(
        ssh_base,
        f"mkdir -p {q_dir}/data {q_dir}/bin {q_dir}/auth/codex {q_dir}/auth/claude {q_dir}/auth/agy "
        f"&& chmod 700 {q_dir}/data {q_dir}/auth {q_dir}/auth/codex {q_dir}/auth/claude {q_dir}/auth/agy",
    )
    run_ssh(ssh_base, f"tar -xzf - -C {q_dir}", stdin_bytes=bundle_bytes)
    print(f"Extracted dist/ and package.json to {remote_dir}")

    if args.service_file:
        svc_path = Path(args.service_file)
        if not svc_path.exists():
            raise RuntimeError(f"Service file not found: {svc_path}")
        run_ssh(
            ssh_base,
            "cat > /etc/systemd/system/t3-remote-host.service && systemctl daemon-reload",
            stdin_bytes=svc_path.read_bytes().replace(b"\r\n", b"\n"),
        )
        print(f"Installed systemd unit from {svc_path}")

    if args.sync_codex_auth:
        auth_json = Path.home() / ".codex" / "auth.json"
        if not auth_json.exists():
            raise RuntimeError(f"Local Codex auth file not found: {auth_json}")
        run_ssh(
            ssh_base,
            f"umask 077 && cat > {q_dir}/auth/codex/auth.json && chmod 600 {q_dir}/auth/codex/auth.json",
            stdin_bytes=auth_json.read_bytes(),
        )
        print("Synced local ~/.codex/auth.json (0600)")

    if not args.skip_npm_install:
        install_out = run_ssh(
            ssh_base,
            f"cd {q_dir} && if [ ! -x node_modules/.bin/codex ] || [ ! -x node_modules/.bin/claude ] || [ ! -d node_modules/ws ]; then npm install --omit=dev --no-audit --no-fund; fi "
            f"&& ./node_modules/.bin/codex --version && ./node_modules/.bin/claude --version "
            f"&& if [ -x ./bin/antigravity ]; then AGY_CLI_DISABLE_AUTO_UPDATE=true ./bin/antigravity --version; else echo 'agy: not installed'; fi && node -v",
        )
        print("Remote runtime verified:\n" + install_out.strip())

    if args.restart:
        status = run_ssh(
            ssh_base,
            "systemctl restart t3-remote-host.service && sleep 1 && systemctl is-active t3-remote-host.service",
        ).strip()
        print(f"t3-remote-host.service: {status}")


if __name__ == "__main__":
    main()
