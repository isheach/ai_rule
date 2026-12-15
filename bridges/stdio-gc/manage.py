"""Manage only the command of existing DSH stdio registrations on Windows."""
import argparse
import asyncio
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import tomllib


def digest(data):
    return hashlib.sha256(data).hexdigest()


def entries(config):
    result = {}
    for name, opts in config.get("mcp_servers", {}).items():
        if not re.fullmatch(r"(?:dsh-(?:opencode-go|root-pool|framework)|sol-coordinator)(?:-[a-zA-Z0-9_-]+)?", name):
            continue
        if not opts.get("enabled", True) or "url" in opts:
            continue
        kind = "dsh" if name.startswith("dsh-opencode-go") else "sol" if name.startswith("sol-") else "pool"
        args = opts.get("args") or []
        if not args or not Path(args[0]).is_absolute() or not Path(args[0]).is_file() or not Path(args[0]).match(f"bridges/{kind}/server.mjs"):
            raise ValueError(f"{name}: unexpected or missing local bridge")
        command = Path(opts.get("command", ""))
        if not command.is_absolute() or not command.is_file():
            raise ValueError(f"{name}: missing executable")
        result[name] = opts
    if not result:
        raise ValueError("No supported registration")
    return result


def replace_commands(original, replacements):
    text = original.decode("utf-8")
    data = tomllib.loads(text.removeprefix("\ufeff"))
    expected = copy.deepcopy(data)
    for name, command in replacements.items():
        expected["mcp_servers"][name]["command"] = str(command)
    section = None
    processed = set()
    lines = text.splitlines(keepends=True)
    for idx, line in enumerate(lines):
        if line.lstrip("\ufeff \t").startswith("["):
            header = re.match(r"^\ufeff?[ \t]*\[mcp_servers\.([\w-]+)\][ \t]*(?:#.*)?\r?\n?$", line)
            section = header[1] if header else None
        if section not in replacements:
            continue
        match = re.fullmatch(r'''([ \t]*command[ \t]*=[ \t]*)(?:'[^']*'|"(?:\\.|[^"\\])*")([ \t]*(?:#[^\n\r]*)?(?:\r?\n)?)''', line)
        if not match:
            continue
        if section in processed:
            raise ValueError(f"{section}: duplicate command")
        lines[idx] = match[1] + json.dumps(str(replacements[section]), ensure_ascii=False) + match[2]
        processed.add(section)
    updated = "".join(lines)
    if processed != set(replacements) or tomllib.loads(updated.removeprefix("\ufeff")) != expected:
        raise ValueError("Unsupported TOML structure or unrelated settings changed")
    return updated.encode("utf-8")


def commit(config, before, after):
    if before == after:
        return
    folder = config.parent / "dsh-stdio-backups"
    folder.mkdir(exist_ok=True)
    backup = folder / (digest(before) + ".toml.bak")
    if not backup.exists():
        with backup.open("xb") as out:
            out.write(before)
    if backup.read_bytes() != before:
        raise RuntimeError("Backup verification failed")
    with tempfile.NamedTemporaryFile(dir=config.parent, delete=False, suffix=".tmp") as out:
        tmp = Path(out.name)
        out.write(after)
        out.flush()
        os.fsync(out.fileno())
    try:
        if config.read_bytes() != before:
            raise RuntimeError("Configuration changed concurrently")
        os.replace(tmp, config)
    finally:
        tmp.unlink(missing_ok=True)
    print("backup", backup)


async def exchange(proc, method, number, params=None):
    message = {"jsonrpc": "2.0", "id": number, "method": method, "params": params or {}}
    proc.stdin.write((json.dumps(message) + "\n").encode())
    await proc.stdin.drain()
    line = await asyncio.wait_for(proc.stdout.readline(), 20)
    if not line:
        raise RuntimeError("Bridge closed before reply")
    answer = json.loads(line)
    if answer.get("id") != number or "result" not in answer:
        raise RuntimeError("Unexpected RPC reply")
    return answer["result"]


async def discover(command, opts):
    p = await asyncio.create_subprocess_exec(
        str(command), *opts["args"], cwd=opts.get("cwd"), creationflags=subprocess.CREATE_NO_WINDOW,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, limit=4*1024*1024)
    try:
        hello = await exchange(p, "initialize", 1, {"protocolVersion":"2025-06-18","capabilities":{},
                               "clientInfo":{"name":"dsh-stdio-check","version":"1.0"}})
        p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        tools = await exchange(p, "tools/list", "list-1")
        if not tools.get("tools"):
            raise RuntimeError("No registered tools")
        return p, hello, tools
    except BaseException:
        p.stdin.close()
        await p.wait()
        raise


async def close(proc):
    proc.stdin.close()
    if await asyncio.wait_for(proc.wait(), 35):
        raise RuntimeError("Unclean shutdown")


async def check(name, opts, node, binary):
    old, info, expected = await discover(node, opts)
    await close(old)
    proc, hello, tools = await discover(binary, opts)
    try:
        if hello != info or tools != expected:
            raise RuntimeError(f"{name}: initialization or catalog changed")
        print("ready", name, proc.pid, len(tools["tools"]), flush=True)
        await asyncio.sleep(8)
        await exchange(proc, "ping", "alive")
        if await exchange(proc, "tools/list", "list-2") != expected:
            raise RuntimeError(f"{name}: catalog changed after wake")
    finally:
        await close(proc)
    print("verified", name, flush=True)


async def check_all(chosen, node, binary):
    results = await asyncio.gather(*(check(name, opts, node, binary) for name,opts in chosen.items()), return_exceptions=True)
    failures = {k:str(r) for k,r in zip(chosen,results) if isinstance(r, BaseException)}
    if failures:
        raise RuntimeError(f"Read-only MCP checks failed: {failures}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action",choices=["plan","probe","install","restore"])
    parser.add_argument("--config",type=Path,default=Path.home()/".codex/config.toml")
    parser.add_argument("--node",required=True,type=Path)
    parser.add_argument("--binary",required=True,type=Path)
    args=parser.parse_args()
    config, node, binary = args.config, args.node.resolve(strict=True), args.binary.resolve(strict=True)
    if config.is_symlink() or config.is_junction() or node.name.lower()!="node.exe" or binary.name!="dsh-stdio.exe":
        raise ValueError("Unexpected local path")
    before = config.read_bytes()
    chosen = entries(tomllib.loads(before.decode("utf-8-sig")))
    for name, opts in chosen.items():
        if Path(opts["command"]) not in (node,binary):
            raise ValueError(f"{name}: custom command preserved; select the original binary")
    target = node if args.action=="restore" else binary
    changed={k:target for k,opts in chosen.items() if Path(opts["command"])!=target}
    print("entries",len(chosen),"change",len(changed),"config_sha256",digest(before))
    after=replace_commands(before,changed)
    if args.action in ("probe","install"):
        asyncio.run(check_all(chosen,node,binary))
    if args.action in ("install","restore"):
        commit(config,before,after)
        if config.read_bytes()!=after:
            raise RuntimeError("Configuration verification failed")
        print("verified_sha256",digest(after))


if __name__ == "__main__":
    main()
