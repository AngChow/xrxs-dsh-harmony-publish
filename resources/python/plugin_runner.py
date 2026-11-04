#!/usr/bin/env python3
"""
plugin_runner.py - DSH xrxs-harmony-publish 插件子进程包装器

职责:
1. 解析自身参数，`--` 之后为要执行的子脚本及其参数
2. 用同一 Python 可执行文件启动子脚本
3. 子进程环境由 DSH 侧注入（含已解析凭据与 HARMONY_PUBLISH_DISABLE_PROJECT_ENV=1），本脚本原样继承
4. 按行合并子进程 stdout/stderr
5. 对每行输出做精确子串脱敏后，才写入 stdout 与脱敏日志文件
6. 转发 @@HARMONY_PUBLISH_PROGRESS@@ 结构化进度（不写入日志）
7. 捕获 @@HARMONY_PUBLISH_RESULT@@ 结构化结果；子脚本未输出时补发 {"parsed": false}
8. 取消时向整个子进程组转发信号
9. 脱敏日志写入插件运行时目录，文件权限 0600

脱敏键集合通过 PLUGIN_REDACT_KEYS 指定（逗号分隔的环境变量名），
脱敏值实时从本进程 os.environ 读取，凭据不出现在任何 argv 中。
"""

import argparse
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

PROGRESS_PREFIX = "@@HARMONY_PUBLISH_PROGRESS@@"
RESULT_PREFIX = "@@HARMONY_PUBLISH_RESULT@@"
REDACTED = "[redacted]"


def load_secrets() -> dict:
    keys = os.environ.get("PLUGIN_REDACT_KEYS", "")
    secrets = {}
    for key in keys.split(","):
        key = key.strip()
        if not key:
            continue
        value = os.environ.get(key, "")
        if value:
            secrets[key] = value
    return secrets


def redact(line: str, secrets: dict) -> str:
    for value in secrets.values():
        if value and value in line:
            line = line.replace(value, REDACTED)
    return line


def emit(payload: dict) -> None:
    print(RESULT_PREFIX + " " + json.dumps(payload, ensure_ascii=False), flush=True)


class Runner:
    def __init__(self, log_path: Path, secrets: dict):
        self.log_path = log_path
        self.secrets = secrets
        self.result_payload = None
        self._lock = threading.Lock()

    def handle_line(self, line: str, _stream: str) -> None:
        # 结构化结果：只捕获，不回显
        if line.startswith(RESULT_PREFIX):
            raw = line[len(RESULT_PREFIX):].strip()
            try:
                self.result_payload = json.loads(raw)
            except ValueError:
                self.result_payload = None
            return

        safe = redact(line, self.secrets)

        # 结构化进度：转交 DSH 侧（TS 解析），不写入日志
        if line.startswith(PROGRESS_PREFIX):
            with self._lock:
                sys.stdout.write(safe + "\n")
                sys.stdout.flush()
            return

        with self._lock:
            sys.stdout.write(safe + "\n")
            sys.stdout.flush()
            try:
                with open(self.log_path, "a", encoding="utf-8") as handle:
                    handle.write(safe.rstrip("\n") + "\n")
            except OSError:
                pass

    def pump(self, stream, name: str) -> None:
        for raw in iter(stream.readline, ""):
            self.handle_line(raw.rstrip("\n"), name)
        stream.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="DSH harmony-publish plugin runner")
    parser.add_argument("--python", dest="python_exec", required=True,
                        help="用于执行子脚本的 Python 可执行文件路径")
    parser.add_argument("--log-dir", dest="log_dir", required=True,
                        help="脱敏日志目录（插件运行时目录）")
    parser.add_argument("--label", dest="label", default="run",
                        help="日志文件名标签")
    parser.add_argument("cmd", nargs=argparse.REMAINDER,
                        help="-- 之后为子脚本及参数")
    args = parser.parse_args()

    cmd = args.cmd
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        emit({"exitCode": 2, "parsed": False, "error": "no child command"})
        return 2

    log_dir = Path(args.log_dir)
    log_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(log_dir, 0o700)
    except OSError:
        pass
    stamp = time.strftime("%Y%m%d-%H%M%S")
    log_path = log_dir / f"harmony-publish-{args.label}-{stamp}-{os.getpid()}.log"
    log_path.touch(mode=0o600)

    runner = Runner(log_path, load_secrets())

    env = dict(os.environ)
    # 双保险：子脚本自身也不允许读取项目本地明文凭据文件
    env["HARMONY_PUBLISH_DISABLE_PROJECT_ENV"] = "1"
    # 脱敏键列表不需要传给子脚本，避免扩大暴露面
    env.pop("PLUGIN_REDACT_KEYS", None)

    start_ms = time.time() * 1000
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        start_new_session=True,
        text=True,
        errors="replace",
        bufsize=1,
    )

    def forward(signum, _frame):
        try:
            os.killpg(proc.pid, signum)
        except (ProcessLookupError, PermissionError):
            try:
                proc.send_signal(signum)
            except ProcessLookupError:
                pass

    signal.signal(signal.SIGTERM, forward)
    signal.signal(signal.SIGINT, forward)

    threads = [
        threading.Thread(target=runner.pump, args=(proc.stdout, "stdout"), daemon=True),
        threading.Thread(target=runner.pump, args=(proc.stderr, "stderr"), daemon=True),
    ]
    for thread in threads:
        thread.start()
    return_code = proc.wait()
    for thread in threads:
        thread.join(timeout=10)

    duration_ms = int(time.time() * 1000 - start_ms)
    if runner.result_payload is None:
        payload = {
            "exitCode": return_code if return_code is not None else -1,
            "parsed": False,
            "durationMs": duration_ms,
            "log": log_path.name,
        }
    else:
        payload = dict(runner.result_payload)
        payload.setdefault("parsed", True)
        payload.setdefault("durationMs", duration_ms)
        payload["log"] = log_path.name
    emit(payload)
    return return_code if return_code is not None else 1


if __name__ == "__main__":
    sys.exit(main())
