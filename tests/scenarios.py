"""Run the same scripted tool calls through pi and oppi and check what the model sees.

usage: python tests/scenarios.py [--local] [scenario ...]

By default each run gets a Linux container (build it once, from the repository root:
docker build -t oppi-test -f tests/docker/Dockerfile .). --local runs lock/'s pi on this Linux machine instead,
in a temporary directory with an empty HOME and its own port, and afterwards stops only the processes that run
started. Scenarios that could reach other processes (docker_only) are skipped there.

Each scenario: a script of assistant turns for tests/mock_llm.py, optional setup and post-check shell run
in the same place, and checks on what each harness returned. Prints the results and writes
tests/out/<scenario>/<harness>/ (recorded requests, pi's json output, post-check output).
Exits with 1 if a check fails, 2 if the scenarios cannot run. The checks on pi pin the behaviour the README
compares oppi with.
"""
import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "tests" / "out"
IMAGE = "oppi-test"
APP, PORT, PORT2 = "@APP@", "@PORT@", "@PORT2@"  # the working directory and two free ports of the run

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="


def bash(command, timeout=None):
    args = {"command": command}
    if timeout is not None:
        args["timeout"] = timeout
    return {"name": "bash", "arguments": args}


SCENARIOS = {
    # a server started with & and no redirect, then used in a later call, then checked after the agent exits
    "bg_server_no_redirect": dict(
        turns=[{"tool_calls": [bash(f"python3 -m http.server {PORT} &\nsleep 1; echo started")]},
               {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' localhost:{PORT}; echo")]},
               {"content": "done"}],
        post=f"sleep 1; curl -s -o /dev/null -w 'after-exit:%{{http_code}}' localhost:{PORT} || echo after-exit:DEAD"),
    # a command that times out after starting a background server: the server must survive
    "timeout_keeps_bg": dict(
        turns=[{"tool_calls": [bash(f"nohup python3 -m http.server {PORT2} > {APP}/s.log 2>&1 &\nsleep 60", timeout=3)]},
               {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' localhost:{PORT2}; echo")]},
               {"content": "done"}],
        post=f"curl -s -o /dev/null -w 'after-exit:%{{http_code}}' localhost:{PORT2} || echo after-exit:DEAD"),
    # the same with node, which does not keep SIGINT ignored
    "timeout_keeps_bg_node": dict(
        setup=f"echo \"require('http').createServer((q, r) => r.end('ok')).listen({PORT2})\" > {APP}/server.js",
        turns=[{"tool_calls": [bash(f"nohup node server.js > {APP}/s.log 2>&1 &\nsleep 60", timeout=3)]},
               {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' localhost:{PORT2}; echo")]},
               {"content": "done"}],
        post=f"curl -s -o /dev/null -w 'after-exit:%{{http_code}}' localhost:{PORT2} || echo after-exit:DEAD"),
    # no timeout given: oppi stops it at its default (OPPI_BASH_TIMEOUT=5 here), pi waits until the run is killed
    "hang_no_timeout": dict(
        turns=[{"tool_calls": [bash("echo begin; sleep 400")]}, {"content": "done"}],
        env={"OPPI_BASH_TIMEOUT": "5"}, run_timeout=25),
    # long output: an error near the start and one at the end
    "long_output": dict(
        turns=[{"tool_calls": [bash("echo 'FIRST: error: missing header foo.h'; seq 1 60000; echo 'LAST: Traceback: ValueError'; exit 2")]},
               {"content": "done"}]),
    "progress_bar": dict(
        turns=[{"tool_calls": [bash("for i in $(seq 1 200); do printf '\\rdownloading %d%%' $i; done; printf '\\nfinished\\n'")]},
               {"content": "done"}]),
    "image_read": dict(
        setup=f"echo {PNG} | base64 -d > @APP@/chart.png",
        turns=[{"tool_calls": [{"name": "read", "arguments": {"path": "@APP@/chart.png"}}]}, {"content": "done"}]),
    "multi_edit": dict(
        setup="printf 'def add(a, b):\\n    return a - b\\n\\n\\ndef mul(a, b):\\n    return a + b\\n' > @APP@/m.py",
        turns=[{"tool_calls": [{"name": "edit", "arguments": {"path": "@APP@/m.py", "edits": [
            {"oldText": "return a - b", "newText": "return a + b"}, {"oldText": "return a + b\n", "newText": "return a * b\n"}]}}]},
               {"tool_calls": [{"name": "edit", "arguments": {"path": "@APP@/m.py", "edits": [
                   {"oldText": "    return a - b", "newText": "    return a + b"}, {"oldText": "    return a + b\n", "newText": "    return a * b\n"}]}}]},
               {"content": "done"}],
        post="cat @APP@/m.py"),
    # argument names other harnesses use
    "aliases": dict(
        setup="printf 'x = 1\\n' > @APP@/a.py",
        turns=[{"tool_calls": [{"name": "read", "arguments": {"file_path": "@APP@/a.py"}}]},
               {"tool_calls": [{"name": "edit", "arguments": {"file_path": "@APP@/a.py", "old_string": "x = 1", "new_string": "x = 2"}}]},
               {"tool_calls": [{"name": "bash", "arguments": {"cmd": "cat @APP@/a.py"}}]},
               {"tool_calls": [{"name": "bash", "arguments": {"command": "sleep 0.1; echo ok", "timeoutSeconds": 10}}]},
               {"content": "done"}]),
    "missing_arg": dict(
        turns=[{"tool_calls": [{"name": "read", "arguments": {"pathh": "@APP@/x"}}]},
               {"tool_calls": [{"name": "bash", "arguments": {}}]}, {"content": "done"}]),
    # the task names a file; the model kills "its" server with pkill -f: the agent must survive.
    # pkill reaches every process of the machine, so this one never runs outside a container.
    "self_kill": dict(
        docker_only=True,
        task="Write server.py and run it.",
        turns=[{"tool_calls": [bash("pkill -9 -f server.py; echo survived")]}, {"content": "done"}]),
    "write": dict(
        turns=[{"tool_calls": [{"name": "write", "arguments": {"path": "@APP@/new/f.txt", "content": "a\nb\n"}}]}, {"content": "done"}],
        post="cat @APP@/new/f.txt"),
}


def finished(requests):
    """pi ran to the end of the script and exited normally."""
    return (f"exits with 0 after {requests} requests", lambda r: (r["exit"], r["requests"]) == (0, requests))


def result(i, pattern, wanted=True):
    """Tool result i matches a regular expression (or does not)."""
    return (f"result {i} {'has' if wanted else 'does not have'} {pattern!r}", lambda r: bool(re.search(pattern, r["results"][i])) == wanted)


def post(pattern):
    return (f"the check afterwards prints {pattern!r}", lambda r: re.search(pattern, r["post"]) is not None)


FIXED = r"def add\(a, b\):\n    return a \+ b\n\n\ndef mul\(a, b\):\n    return a \* b$"
# per scenario: (description, predicate) for both harnesses, for pi and for oppi
CHECKS = {
    "bg_server_no_redirect": dict(
        both=[finished(3), result(0, "started")],
        pi=[result(1, "200", False), post("after-exit:DEAD")],
        oppi=[result(1, "^200"), post("after-exit:200")]),
    "timeout_keeps_bg": dict(
        both=[finished(3), result(0, "timed out")],
        pi=[result(1, "200", False), post("after-exit:DEAD")],
        oppi=[result(0, r"background jobs still running: python3 \(pid \d+\)"), result(1, "^200"), post("after-exit:200")]),
    "timeout_keeps_bg_node": dict(
        both=[finished(3), result(0, "timed out")],
        pi=[result(1, "200", False), post("after-exit:DEAD")],
        oppi=[result(0, r"background jobs still running: node \(pid \d+\)"), result(1, "^200"), post("after-exit:200")]),
    "hang_no_timeout": dict(
        pi=[("is still waiting when the run is stopped", lambda r: r["exit"] is None and r["requests"] == 1)],
        oppi=[finished(2), result(0, r"^begin\n\[timed out after 5")]),
    "long_output": dict(
        both=[finished(2), result(0, "LAST: Traceback: ValueError"), result(0, "exit(ed with)? code 2")],
        pi=[result(0, "FIRST: error", False)],
        oppi=[result(0, "^FIRST: error: missing header foo.h"), result(0, "grep -n"),
              ("result 0 is about 12,000 characters", lambda r: len(r["results"][0]) < 13000)]),
    "progress_bar": dict(
        both=[finished(2), result(0, "downloading 200%\nfinished")],
        pi=[result(0, "downloading 1%")],
        oppi=[result(0, "^downloading 200%")]),
    "image_read": dict(
        both=[finished(2), result(0, r"\[image/png\]")],
        pi=[],  # Pi names the file too, but only from later versions than the benchmark's 1.2.0
        oppi=[result(0, r"^Image \S+/chart\.png \[image/png\]")]),
    "multi_edit": dict(
        both=[finished(3), post(FIXED), result(1, r"Could not find edits\[0\]")],
        pi=[result(0, r"return a \+ b", False)],
        oppi=[result(0, r"-2     return a - b\n\+2     return a \+ b"), result(0, r"-6     return a \+ b\n\+6     return a \* b")]),
    "aliases": dict(
        both=[finished(5), result(3, "^ok")],
        pi=[result(i, "Validation failed") for i in range(3)],
        oppi=[result(0, "^x = 1"), result(1, r"-1 x = 1\n\+1 x = 2"), result(2, "^x = 2")]),
    "missing_arg": dict(
        both=[finished(3)],
        pi=[result(0, "Validation failed"), result(1, "Validation failed")],
        oppi=[result(0, r'missing required argument "path"\. Unknown argument "pathh"\. read takes: path .*offset.*limit'),
              result(1, r'missing required argument "command"\. bash takes: command .*timeout')]),
    # the shell running pkill matches too, so "survived" may never be printed: what counts is that the run goes on
    "self_kill": dict(both=[finished(2)]),
    "write": dict(both=[finished(2), post(r"^a\nb$")], oppi=[result(0, r"^Wrote \S+/new/f\.txt \(2 lines")]),
}


def free_port():
    s = socket.socket()
    s.bind(("", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def fill(value, app, ports):
    """The scenario's commands with the run's directory and ports."""
    if isinstance(value, dict):
        return {k: fill(v, app, ports) for k, v in value.items()}
    if isinstance(value, list):
        return [fill(v, app, ports) for v in value]
    if isinstance(value, str):
        return value.replace(APP, app).replace(PORT, str(ports[0])).replace(PORT2, str(ports[1]))
    return value


PI_ARGS = ["--print", "--mode", "json", "--provider", "mock", "--model", "mock"]


def run_docker(sc, harness, task, out, limit):
    """Returns pi's exit code and seconds, or None and the limit when it had to be stopped."""
    ext = "-e /oppi/extension/oppi.ts " if harness == "oppi" else ""
    env = " ".join(f"{k}={v}" for k, v in sc.get("env", {}).items())
    script = (
        f"{sc.get('setup', 'true')}; "
        f"start=$(date +%s%N); {env} PI_CODING_AGENT_DIR=/agent MOCK_KEY=x "
        f"pi {' '.join(PI_ARGS)} {ext}-- \"$TASK\" > /out/pi.jsonl 2>/out/pi.err; "
        f"echo \"$? $(( ($(date +%s%N) - start) / 1000000 ))\" > /out/status; "
        f"({sc.get('post', 'true')}) > /out/post.txt 2>&1"
    )
    # The task goes in through the environment, for both harnesses, so that the wrapper shell's command line does
    # not hold it. Harbor's Pi adapter, which oppi_harbor uses unchanged, puts it in that command line: there,
    # self_kill's pkill -f also kills the wrapper, whichever harness runs.
    name = f"oppi-sc-{uuid.uuid4().hex[:12]}"
    try:
        r = subprocess.run(["docker", "run", "--rm", "--init", "--name", name, "--add-host=host.docker.internal:host-gateway", "-e", f"TASK={task}",
                            "-v", f"{ROOT}:/oppi:ro", "-v", f"{out}:/out", "-v", f"{out / 'agent'}:/agent",
                            IMAGE, "bash", "-c", script], capture_output=True, text=True, timeout=limit)
        if r.returncode == 125:  # docker itself failed
            raise SystemExit(f"docker run failed: {r.stderr.strip()}")
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "kill", name], capture_output=True)
    if not (out / "status").exists():
        return None, limit
    code, ms = (out / "status").read_text().split()
    return int(code), int(ms) / 1000


def stop_marked(mark):
    """Stop the processes a local run left behind: those that inherited its unique environment variable."""
    for _ in range(20):
        found = False
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit() or int(proc.name) == os.getpid():
                continue
            try:
                if mark.encode() in (proc / "environ").read_bytes().split(b"\0"):
                    found = True
                    os.kill(int(proc.name), signal.SIGKILL)
            except OSError:
                pass
        if not found:
            return
        time.sleep(0.1)


def run_local(sc, harness, task, out, limit, app):
    # Nothing from the caller's environment: no real key, login or setting can be used.
    mark = f"OPPI_SCENARIO_RUN={uuid.uuid4().hex}"
    home = app.parent / "home"
    home.mkdir()
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "TMPDIR": str(app.parent), "TERM": "dumb", "LANG": "C.UTF-8", "PI_OFFLINE": "1", "MOCK_KEY": "x",
           "PI_CODING_AGENT_DIR": str(out / "agent"), "OPPI_OUTPUT_DIR": str(app.parent / "output"), **sc.get("env", {})}
    env.update([mark.split("=")])
    shell = lambda command: subprocess.run(["bash", "-c", command], cwd=app, env=env, capture_output=True, text=True, timeout=30)
    ext = ["-e", str(ROOT / "extension" / "oppi.ts")] if harness == "oppi" else []
    try:
        shell(sc.get("setup", "true")).check_returncode()
        start = time.monotonic()
        with open(out / "pi.jsonl", "w") as stdout, open(out / "pi.err", "w") as stderr:
            p = subprocess.Popen([ROOT / "lock/node_modules/.bin/pi", *PI_ARGS, *ext, "--", task], cwd=app, env=env,
                                 stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, start_new_session=True)
            try:
                code = p.wait(limit)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
                code = None
        seconds = time.monotonic() - start
        post = shell(sc.get("post", "true"))
        (out / "post.txt").write_text(post.stdout + post.stderr)
        return code, seconds
    finally:
        stop_marked(mark)


def run(name, harness, sc, local):
    out = OUT / name / harness
    shutil.rmtree(out, ignore_errors=True)
    (out / "agent").mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="oppi-scenario-") as tmp:
        app = Path(tmp) / "app"
        app.mkdir()
        sc = fill(sc, str(app) if local else "/app", (free_port(), free_port()) if local else (8000, 8001))
        (out / "script.json").write_text(json.dumps(sc["turns"]))
        port = free_port()
        host = "127.0.0.1" if local else "host.docker.internal"
        models = {"providers": {"mock": {"baseUrl": f"http://{host}:{port}/v1", "apiKey": "MOCK_KEY", "api": "openai-completions",
                                         "models": [{"id": "mock", "contextWindow": 200000, "maxTokens": 8000, "input": ["text"],
                                                     "compat": {"supportsDeveloperRole": False}}]}}}
        (out / "agent" / "models.json").write_text(json.dumps(models))
        mock = subprocess.Popen([sys.executable, str(ROOT / "tests" / "mock_llm.py"), str(port), str(out / "script.json"), str(out / "requests")])
        try:
            wait_for(port)
            args = (sc, harness, sc.get("task", "Do the task."), out, sc.get("run_timeout", 60))
            code, seconds = run_local(*args, app) if local else run_docker(*args)
        finally:
            mock.terminate()
            mock.wait()
    reqs = sorted((out / "requests").glob("req-*.json"))
    results = []
    if reqs:
        messages = json.loads(reqs[-1].read_text())["messages"]
        results = [m.get("content") for m in messages if m.get("role") == "tool"]
        # images may come in a user message after the tool result
        results += [m["content"] for m in messages[1:] if m.get("role") == "user" and isinstance(m.get("content"), list)
                    and any(part.get("type") != "text" for part in m["content"])]
    return dict(exit=code, seconds=seconds, requests=len(reqs),
                post=(out / "post.txt").read_text().strip() if (out / "post.txt").exists() else "",
                results=[t if isinstance(t, str) else json.dumps(t) for t in results])


def wait_for(port):
    for _ in range(100):
        try:
            return socket.create_connection(("127.0.0.1", port), 1).close()
        except OSError:
            time.sleep(0.1)
    raise SystemExit("tests/mock_llm.py did not start")


def show(text, n=900):
    return text if len(text) <= n else text[: n // 2] + f" …[{len(text) - n} chars]… " + text[-n // 2:]


def failures(name, harness, r):
    """The descriptions of the checks that do not hold. A check that raises (a missing result, say) fails."""
    failed = []
    for description, check in CHECKS[name].get("both", []) + CHECKS[name].get(harness, []):
        try:
            ok = check(r)
        except (IndexError, TypeError):
            ok = False
        if not ok:
            failed.append(description)
    return failed


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--local", action="store_true", help="run without Docker")
    parser.add_argument("scenario", nargs="*", help=", ".join(SCENARIOS))
    a = parser.parse_args()
    if unknown := [n for n in a.scenario if n not in SCENARIOS]:
        parser.error(f"no such scenario: {', '.join(unknown)}")
    if a.local and not sys.platform.startswith("linux"):
        parser.error("--local needs Linux")
    if a.local and not (ROOT / "lock/node_modules/.bin/pi").exists():
        parser.error("--local needs pi: cd lock && npm ci --ignore-scripts")
    if not a.local and (shutil.which("docker") is None or subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True).returncode):
        parser.error(f"Docker is not running or has no {IMAGE} image (see --help), or use --local")
    failed = ran = 0
    for name in a.scenario or SCENARIOS:
        print(f"\n===== {name}")
        if a.local and SCENARIOS[name].get("docker_only"):
            print("skipped: only safe in a container")
            continue
        for harness in ("pi", "oppi"):
            r = run(name, harness, SCENARIOS[name], a.local)
            wrong = failures(name, harness, r)
            ran += 1
            failed += bool(wrong)
            print(f"--- {harness}: {'FAIL' if wrong else 'ok'} exit={r['exit']} seconds={r['seconds']:.1f} requests={r['requests']} post={r['post']!r}")
            for i, t in enumerate(r["results"]):
                print(f"  result {i}: {show(t)}")
            for w in wrong:
                print(f"  FAILED: {w}")
    print(f"\n{ran - failed} of {ran} runs as expected")
    return 1 if failed or not ran else 0


if __name__ == "__main__":
    sys.exit(main())
