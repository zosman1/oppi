// node --test tests/unit/core.test.mjs   (Node >= 22.18, Linux; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
	readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = /^(@earendil-works\/|typebox)/.test(specifier) && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});

const work = mkdtempSync(join(tmpdir(), "oppi-core-"));
// Commands here write without end and run without end. Whatever breaks, and even if this process is
// killed: no file grows past a limit that all processes started from here inherit, and a janitor stops
// what is left. It knows the processes by a mark in their arguments or by their directory.
if (spawnSync("prlimit", ["--pid", String(process.pid), "--fsize=300000000"]).status !== 0) throw new Error("cannot limit file sizes: install util-linux (prlimit)");
const janitor = spawn(process.execPath, ["-e", `
	const { readdirSync, readFileSync, readlinkSync, rmSync } = require("node:fs");
	const mark = /\\b\\d{3}\\.${process.pid}\\b/;
	const sweep = () => {
		let found = 0;
		for (const pid of readdirSync("/proc")) {
			if (!/^\\d+$/.test(pid) || Number(pid) === process.pid) continue;
			try {
				if (!mark.test(readFileSync("/proc/" + pid + "/cmdline", "utf8")) && !readlinkSync("/proc/" + pid + "/cwd").startsWith(${JSON.stringify(work)})) continue;
				process.kill(Number(pid), "SIGKILL");
				found++;
			} catch {}
		}
		return found;
	};
	process.stdin.resume().on("close", () => {
		let quiet = 0;
		const timer = setInterval(() => {
			quiet = sweep() ? 0 : quiet + 1;
			if (quiet < 5) return;
			clearInterval(timer);
			for (const dir of ["full", "out"]) require("node:child_process").spawnSync("umount", ["${work}/" + dir], { stdio: "ignore" });
			rmSync(${JSON.stringify(work)}, { recursive: true, force: true });
		}, 50);
	});`], { cwd: "/", detached: true, stdio: ["pipe", "ignore", "inherit"] });
janitor.unref();
janitor.stdin.unref();
const out = join(work, "out");
mkdirSync(out, { mode: 0o700 });
spawnSync("mount", ["-t", "tmpfs", "-o", "size=400m,mode=700", "tmpfs", out]); // if we may
process.env.OPPI_OUTPUT_DIR = out;
process.env.PI_CODING_AGENT_DIR = join(work, "agent"); // no settings of the machine's user
delete process.env.OPPI_BASH_TIMEOUT;
delete process.env.OPPI_MAX_OUTPUT_CHARS;
const maxLog = 40_000_000;
process.env.OPPI_MAX_LOG_BYTES = String(maxLog);
const oppi = await import("../../extension/oppi.ts");
const full = join(work, "full"); // a tiny filesystem, mounted here if we may
mkdirSync(full);
const mounted = spawnSync("mount", ["-t", "tmpfs", "-o", "size=64k", "tmpfs", full]).status === 0;
after(async () => {
	janitor.stdin.end(); // it cleans up
	janitor.ref();
	await new Promise((resolve) => janitor.once("exit", resolve));
});

const tools = {};
const handlers = {};
let activeTools = ["read", "bash", "edit", "write"];
oppi.default({ registerTool: (t) => (tools[t.name] = t), on: (name, handler) => (handlers[name] = handler), getActiveTools: () => activeTools });

let dirs = 0;
const dir = () => {
	const d = join(work, `d${++dirs}`);
	mkdirSync(d);
	return d;
};
const call = (name, args, { signal, onUpdate, cwd = work, mode = "print" } = {}) => {
	const tool = tools[name];
	return tool.execute("id", tool.prepareArguments(args), signal, onUpdate, { cwd, mode, isProjectTrusted: () => true });
};
const text = (result) => result.content[0].text;
const bash = async (command, extra = {}, options) => call("bash", { command, ...extra }, options);
/** Polls: how long things take depends on the machine's load. */
const until = async (done, ms = 20_000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await done()) return true;
	return false;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Processes are told apart by a mark in their arguments that no other test or test run uses.
let marks = 100;
const mark = () => `${++marks}.${process.pid}`;
const anyMark = new RegExp(`\\b\\d{3}\\.${process.pid}\\b`, "g");
/**
 * Pids of the processes with `m` in their arguments; unless `any`, only those with no other mark, as a
 * subshell shows its shell's whole command.
 */
const pidsOf = (m, any = false) =>
	readdirSync("/proc").filter((pid) => {
		if (!/^\d+$/.test(pid)) return false;
		try {
			const found = new Set(readFileSync(`/proc/${pid}/cmdline`, "utf8").match(anyMark));
			return found.has(m) && (any || found.size === 1) && !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
		} catch {
			return false;
		}
	});
const running = (m) => pidsOf(m).length > 0;
const killMarked = (...list) => {
	for (let pids; (pids = list.flatMap((m) => pidsOf(m, true))).length > 0; )
		for (const pid of pids) {
			try {
				process.kill(Number(pid), "SIGKILL");
			} catch {}
		}
};
const has = (program) => spawnSync("which", [program]).status === 0;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("an aborted signal never runs the command", async () => {
	const d = dir();
	const result = await bash("touch ran", {}, { cwd: d, signal: AbortSignal.abort() });
	assert.match(text(result), /\[command aborted\]/);
	assert.ok(!existsSync(join(d, "ran")));
});

test("a timeout stops the foreground, keeps background jobs and says so", { timeout: 180_000 }, async () => {
	const d = dir();
	const file = (name, content) => (writeFileSync(join(d, name), content), name);
	file("idle.js", "setInterval(() => {}, 1000)");
	file("int.js", "process.on('SIGINT', () => process.exit(0)); setInterval(() => {}, 1000)");
	file("child.js", "require('child_process').spawn('node', ['idle.js', process.argv[2]], { stdio: 'ignore' }); setInterval(() => {}, 1000)");
	file("int.py", "import signal, sys, time\nsignal.signal(signal.SIGINT, lambda *a: sys.exit(0))\ntime.sleep(500)\n");
	file("ignore.py", "import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\ntime.sleep(500)\n");
	file("quit.py", "import signal, time\nsignal.signal(signal.SIGQUIT, lambda *a: 0)\ntime.sleep(500)\n"); // as Go and Java do
	file("system.py", "import os, sys\nos.system('sleep ' + sys.argv[1])\nopen(sys.argv[1] + '.next', 'w')\n");
	file("group.py", "import subprocess, sys, time\nsubprocess.Popen(['node', 'idle.js', sys.argv[1]], process_group=0)\ntime.sleep(500)\n");
	// background: [name, what runs before the foreground command, with {M} for the mark]
	const keep = [
		["sleep", "sleep {M} &"],
		["nohup", "nohup sleep {M} >/dev/null 2>&1 &"],
		["setsid", "setsid sleep {M} >/dev/null 2>&1 &"],
		["node", "node idle.js {M} >/dev/null 2>&1 &"],
		["node with a SIGINT handler", "nohup node int.js {M} >/dev/null 2>&1 &"],
		["node with stdin redirected", "node int.js {M} >/dev/null 2>&1 </dev/null &"],
		["a node pipeline", "node idle.js {M} | node idle.js {M} &"],
		["Python with a SIGINT handler", "python3 int.py {M} &"],
		["Python with a SIGQUIT handler", "nohup python3 quit.py {M} >/dev/null 2>&1 &"],
		["job control", "set -m; node int.js {M} >/dev/null 2>&1 &"],
		["job control, another program", "set -m\npython3 quit.py {M} &\nset +m"],
		["a group", "{ node int.js {M}; echo; } &"],
		["a loop", "while :; do node int.js {M}; done >/dev/null 2>&1 </dev/null &"],
		["a detached subshell", "(node int.js {M} &)"],
		["dash", "dash -c 'node int.js {M} & sleep 0.2'"],
		["started in a loop over names", "for i in {M}; do node int.js $i & done"],
		["a coprocess", "coproc sleep {M}"],
		["coreutils timeout", "nohup timeout 100 node idle.js {M} >/dev/null 2>&1 &"],
		["two on one line", "node idle.js {M} & node idle.js {M} &"],
	];
	if (has("java")) {
		file("Idle.java", "public class Idle { public static void main(String[] a) throws Exception { Thread.sleep(500000); } }");
		keep.push(["Java", "nohup java Idle.java {M} >/dev/null 2>&1 &"]);
	}
	if (has("go")) {
		file("idle.go", 'package main\nimport "net"\nimport "net/http"\nfunc main() { l, _ := net.Listen("tcp", "127.0.0.1:0"); http.Serve(l, nil) }\n');
		if (spawnSync("go", ["build", "-o", "idle", "idle.go"], { cwd: d, timeout: 90_000 }).status === 0) keep.push(["Go net/http", "nohup ./idle {M} >/dev/null 2>&1 &"]);
	}
	const stop = [
		["sleep", "sleep {M}"],
		["coreutils timeout", "timeout 100 sleep {M}"],
		["a child that ignores INT", "(trap '' INT; sleep {M})"],
		["a shell that ignores INT and QUIT", `bash -c "trap '' INT QUIT; sleep {M}; true"`],
		["a child that exits 0 on INT", "python3 int.py {M}"],
		["Python that ignores INT", "nohup python3 ignore.py {M}"],
		["Python os.system", "python3 system.py {M}"],
		["Perl system", `perl -e 'system("sleep {M}"); open(F, ">{M}.next")'`],
		["awk system", `awk 'BEGIN { system("sleep {M}"); print > "{M}.next" }'`],
		["node", "node idle.js {M}"],
		["node with stdin from /dev/null", "node int.js {M} </dev/null"],
		["node with a child", "node child.js {M}"],
		["node with a child and & in an argument", "node child.js {M} 'http://x/?a=1&b=2'"],
		["coreutils timeout and & in an argument", "timeout 100 node idle.js {M} 'a&b'"],
		["a pipeline", "node idle.js {M} | cat"],
		["a command substitution", ": $(node int.js {M})"],
		["make", "printf 'a:\\n\\tsleep {M}\\n' > {M}.mk; make -f {M}.mk"],
		["make with bash as its shell", "printf 'SHELL=/bin/bash\\na:\\n\\tsleep {M}\\n' > {M}.mk; make -f {M}.mk"],
		["a process substitution", "cat <(sleep {M})"],
		["bash started by Perl", `perl -e 'system("bash", "-c", "sleep {M}")'`],
		["bash started by node", `node -e 'require("child_process").spawnSync("bash", ["-c", "sleep {M}"], { stdio: "inherit" })'`],
		["bash started by find", `find . -maxdepth 0 -exec bash -c 'sleep {M}' \\;`],
	];
	const cases = [];
	// every background job before a command that replaces the shell, before one that doesn't, and before `wait`
	for (const [name, line] of keep)
		for (const last of ["sleep {N}", "node int.js {N}\ntouch {N}.next", "wait\ntouch {N}.next"])
			if (last.startsWith("sleep") || !/subshell|dash/.test(name)) cases.push([`${name} / ${last.split("\n")[0]}`, `${line}\n${last}`, true]);
	for (const [name, line] of keep.slice(3, 7)) for (const last of ["timeout 100 sleep {N}", "python3 system.py {N}", "node idle.js {N}"]) cases.push([`${name} / ${last}`, `${line}\n${last}`, true]);
	for (const [name, line] of stop) cases.push([name, line.replaceAll("{M}", "{N}"), false], [`${name}, more to do`, `${line.replaceAll("{M}", "{N}")}; touch {N}.next`, false]);
	// what makes a session or process group of its own is to stay
	cases.push(["setsid without &", "setsid node int.js {M}; true", true]);
	cases.push(["Popen(process_group=0)", "python3 group.py {M}", true]);
	const problems = [];
	const check = async ([name, line, kept]) => {
		const [m, n] = [mark(), mark()];
		const result = await bash(line.replaceAll("{M}", m).replaceAll("{N}", n), { timeout: 4 }, { cwd: d }).finally(() => setTimeout(killMarked, 2000, m, n));
		const says = text(result);
		await sleep(50);
		if (running(n) || existsSync(join(d, `${n}.next`))) problems.push(`${name}: the foreground went on`);
		if (kept && !running(m)) problems.push(`${name}: the background job was stopped`);
		if (!says.includes(kept ? "background jobs still running: " : "no background jobs were found running") || !result.isError || !result.details.timedOut) problems.push(`${name}: ${says}`);
		killMarked(m, n);
	};
	const queue = [...cases];
	await Promise.all(Array.from({ length: 12 }, async () => { while (queue.length) await check(queue.shift()); }));
	assert.deepEqual(problems, []);
});

test("a timeout names the background jobs that are left", async () => {
	const [a, b] = [mark(), mark()];
	const result = await bash(`nohup timeout 100 sleep ${a} >/dev/null 2>&1 &\n(exit 1) &\nsleep ${b}`, { timeout: 1 });
	const [, listed] = /background jobs still running: (.*?)\. If it needs longer/.exec(text(result));
	assert.match(listed, /^timeout \(pid \d+\), sleep \(pid \d+\)$/);
	for (const [, pid] of listed.matchAll(/pid (\d+)/g)) assert.doesNotThrow(() => process.kill(Number(pid), 0));
	killMarked(a);
	const many = await bash(`for i in $(seq 10); do sleep ${a} & done; sleep ${b}`, { timeout: 1 });
	assert.match(text(many), /(sleep \(pid \d+\),? ){8}and 2 more\. If/);
	killMarked(a);
});

test("pkill -f as the last command does not kill the shell", async () => {
	const m = mark();
	const result = await bash(`sleep ${m} &\nsleep 0.3\npkill -f 'sleep ${m}'`);
	assert.equal(result.isError, false, text(result));
	assert.ok(!running(m));
});

test("abort keeps background jobs and says so", async () => {
	const abort = new AbortController();
	const [a, b, c] = [mark(), mark(), mark()];
	void until(() => running(a) && running(b) && running(c)).then(() => abort.abort());
	const result = await bash(`nohup sleep ${a} >/dev/null 2>&1 & setsid sleep ${b} >/dev/null 2>&1 & sleep ${c}`, {}, { signal: abort.signal });
	assert.match(text(result), /\[command aborted; background jobs still running: sleep \(pid \d+\), sleep \(pid \d+\)\]/);
	assert.ok(running(a) && running(b) && !running(c));
	killMarked(a, b);
});

test("session shutdown stops the foreground", async () => {
	const m = mark();
	const pending = bash(`sleep ${m}; echo after`);
	await until(() => running(m));
	await handlers.session_shutdown({});
	assert.match(text(await pending), /\[command aborted\]/);
	assert.ok(!running(m));
});

const inOwnProcess = (code) => `
	import { registerHooks } from "node:module";
	registerHooks({ resolve: (s, c, next) => next(s, /^(@earendil-works\\/|typebox)/.test(s) && c.parentURL?.includes("/extension/") ? { ...c, parentURL: ${JSON.stringify(lock)} } : c) });
	const { default: oppi } = await import(${JSON.stringify(new URL("../../extension/oppi.ts", import.meta.url).href)});
	const tools = {}, handlers = {};
	oppi({ registerTool: (t) => (tools[t.name] = t), on: (name, handler) => (handlers[name] = handler) });
	${code}`;

test("Ctrl-C without a terminal stops the foreground before the process dies", async () => {
	const m = mark();
	const script = inOwnProcess(`
		setTimeout(() => process.kill(process.pid, "SIGINT"), 500);
		await tools.bash.execute("id", { command: "sleep ${m}; echo" }, undefined, undefined, {});
		setTimeout(() => {}, 30000);`);
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20_000, encoding: "utf8" });
	assert.equal(child.signal, "SIGINT", child.stderr);
	assert.ok(!running(m));
});

test("an exit while a command is being stopped leaves nothing running or frozen", async () => {
	const d = dir();
	const [m, job] = [mark(), mark()];
	writeFileSync(join(d, "stay.js"), "process.on('SIGINT', () => {}); require('fs').writeFileSync('up', ''); setInterval(() => {}, 1000)");
	// as Pi does: the first SIGTERM starts the shutdown, a second one exits at once
	const script = inOwnProcess(`
		const { existsSync } = await import("node:fs");
		tools.bash.execute("id", { command: "sleep ${job} >/dev/null 2>&1 & (node stay.js ${m}; true); echo" }, undefined, undefined, { cwd: ${JSON.stringify(d)} });
		while (!existsSync(${JSON.stringify(join(d, "up"))})) await new Promise((r) => setTimeout(r, 50));
		void handlers.session_shutdown({});
		setTimeout(() => process.exit(143), 300);`);
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20_000, encoding: "utf8", env: { ...process.env, OPPI_OUTPUT_DIR: join(work, "exit") } });
	assert.equal(child.status, 143, child.stderr);
	await sleep(100);
	assert.ok(!running(m) && running(job));
	assert.deepEqual(pidsOf(m, true).filter((pid) => !pidsOf(job, true).includes(pid) || readFileSync(`/proc/${pid}/stat`, "utf8").includes(") T ")), [], "a frozen shell is left");
	assert.deepEqual(readdirSync(join(work, "exit")), []);
	killMarked(job);
});

test("long output is cut, saved privately and has no lone surrogates", async () => {
	const result = await bash(`python3 -c 'print("x" + "\\U0001F600" * 20000)'`);
	assert.ok(!loneSurrogate.test(text(result)));
	const file = result.details.fullOutputPath;
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.ok(text(result).includes(file));
});

test("huge output is scanned, not held: same ends and line count", async () => {
	const result = await bash("seq 1 900000; printf 'a\\rb\\n'; printf 'last\\r\\n'");
	assert.match(text(result), /^1\n2\n3\n/);
	assert.match(text(result), /900000\nb\nlast$/);
	assert.match(text(result), /of 900002\)/);
});

/** A program that writes about 100 MB/s. `yes` can pass the limit on these processes' files, and die of it, before anyone looks. */
const flood = () => {
	const path = join(work, "flood.js");
	writeFileSync(path, 'const data = "y\\n".repeat(1e6); setInterval(() => require("fs").writeSync(1, data), 20)');
	return path;
};

test("a command that writes too much is stopped, whichever part of it writes", async () => {
	for (const [command, writer] of [["FLOOD M; touch next", "M"], ["FLOOD M & sleep N; touch next", "M"]]) {
		const [m, n, d] = [mark(), mark(), dir()];
		const result = await bash(command.replaceAll("M", m).replaceAll("N", n).replace("FLOOD", `node ${flood()}`), {}, { cwd: d });
		assert.match(text(result), /\[too much output: the command was stopped; no background jobs were found running\. It passed the limit of 40 MB/);
		assert.ok(result.isError && !running(m) && !running(n) && !existsSync(join(d, "next")), writer);
		rmSync(result.details.fullOutputPath);
	}
});

test("the limit on output holds after oppi was killed, and its guard ends", async () => {
	const [m, dead] = [mark(), join(out, "dead")];
	const script = inOwnProcess(`tools.bash.execute("id", { command: "(sleep 1.5; exec node ${flood()} ${m}) & sleep ${m}" }, undefined, undefined, {});`);
	const env = { ...process.env, OPPI_OUTPUT_DIR: dead, OPPI_MAX_LOG_BYTES: "5000000" };
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: "ignore" });
	const guards = () => readdirSync("/proc").filter((pid) => {
		try {
			return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(["oppi-log-guard", "5000000", dead].join("\0"));
		} catch {
			return false;
		}
	});
	// until the command itself runs: node's arguments, and those of its copy that is to become bash, have the mark too
	const runs = (pid) => {
		try {
			return readFileSync(`/proc/${pid}/comm`, "utf8") === "sleep\n";
		} catch {
			return false;
		}
	};
	assert.ok(await until(() => pidsOf(m).some(runs)));
	child.kill("SIGKILL"); // before anything was written
	const [name] = readdirSync(dead);
	const head = () => spawnSync("head", ["-c", "60", join(dead, name)], { encoding: "latin1" }).stdout;
	assert.ok(await until(() => head().startsWith("[oppi: earlier output dropped")));
	assert.equal(guards().length, 1);
	killMarked(m);
	assert.ok(await until(() => guards().length === 0));
});

test("the output of background jobs is kept while they write, up to the limit", async () => {
	const pathIn = (result) => /what they write goes to (\S+)\]/.exec(text(result))[1];
	const result = await bash("(sleep 0.6; echo later) & echo now");
	assert.match(text(result), /^now\n\[background jobs still have/);
	assert.equal(result.isError, false);
	const log = pathIn(result);
	await until(() => readFileSync(log, "utf8").includes("later"));
	assert.equal(readFileSync(log, "utf8"), "now\nlater\n");
	const m = mark();
	const log2 = pathIn(await bash(`(sleep 0.3; exec node ${flood()} ${m}) & sleep 0.1`));
	const dropped = () => spawnSync("head", ["-c", "10000000", log2], { maxBuffer: 1e8 }).stdout.includes("earlier output dropped");
	const wasDropped = await until(dropped);
	killMarked(m);
	assert.ok(wasDropped);
	rmSync(log2);
	// one that ends with the command is no background job
	assert.equal(text(await bash("exec > >(cat); echo hi")), "hi");
});

test("a log deleted meanwhile, or opened anew, costs no output", async () => {
	assert.equal(text(await bash('echo one; rm "$(readlink /proc/$$/fd/1)"; echo two')), "one\ntwo");
	assert.match(text(await bash('rm "$(readlink /proc/$$/fd/1)"; seq 9000')), /^1\n[^]*9000\n\[full output not saved/);
	assert.equal(text(await bash("echo two > /dev/stderr; echo three")), "two\nthree");
});

test("old logs of ours are removed", () => {
	const d = dir();
	const old = ["run-1-2-0123456789ab.full.log", "run-1-3-0123456789ab.log", "run-1-4.full.log", "notes.log", "run-1-5.txt"];
	for (const name of [...old, "run-1-6-0123456789ab.full.log"]) writeFileSync(join(d, name), "");
	for (const name of old) utimesSync(join(d, name), 1, 1);
	symlinkSync("notes.log", join(d, "run-1-7.log"));
	oppi.pruneLogs(d);
	assert.deepEqual(readdirSync(d).sort(), ["notes.log", "run-1-5.txt", "run-1-6-0123456789ab.full.log", "run-1-7.log"]);
});

test("results: exit codes, carriage returns, cuts", async () => {
	const fine = await bash("printf '\\rloading 1%%\\rloading 2%%\\nok\\n'");
	assert.deepEqual([text(fine), fine.isError], ["loading 2%\nok", false]);
	const failed = await bash("echo x; exit 3");
	assert.deepEqual([text(failed), failed.isError, failed.details.exitCode], ["x\n[exit code 3]", true, 3]);
	assert.equal(text(await bash("kill -9 $$")), "(no output)\n[killed by SIGKILL]");
	const cut = oppi.truncateMiddle("a\n".repeat(5000), 900, "/f").text;
	const [head, tail] = cut.split(/\[\.\.\. .* \.\.\.\]\n/);
	assert.deepEqual([head.length, tail.length], [300, 598]);
	assert.match(cut, /lines 151-4701 of 5000\)\. Full output \(5000 lines\): \/f\. Search it with grep -n PATTERN \/f, or print a range with sed -n 'START,ENDp' \/f\./);
});

test("arguments: default and invalid timeouts, missing ones, aliases", async () => {
	assert.match(tools.bash.description, /Stopped after 300s unless/);
	assert.match(tools.bash.parameters.properties.timeout.description, /default 300\)/);
	for (const timeout of [0, -1, Number.NaN]) await assert.rejects(bash("touch ran", { timeout }), /Invalid timeout .*: give a positive number of seconds \(default 300, max 86400\)/);
	assert.ok(!existsSync(join(work, "ran")));
	assert.throws(() => tools.bash.prepareArguments({ comand: "x" }), /^Error: bash: missing required argument "command"\. Unknown argument "comand"\. bash takes: command \(string, required\), timeout \(seconds, optional\)\.$/);
	assert.throws(() => tools.edit.prepareArguments({ path: "f" }), /missing required argument "edits"/);
	assert.throws(() => tools.read.prepareArguments({}), /missing required argument "path"/);
	assert.throws(() => tools.write.prepareArguments({ path: "f" }), /missing required argument "content"/);
	const d = dir();
	writeFileSync(join(d, "f"), "one\ntwo\n");
	const result = await call("edit", { file_path: "f", old_string: "two", new_string: "2" }, { cwd: d });
	assert.equal(text(result), "Edited f (1 replacement). Changed lines (- old, + new):\n 1 one\n-2 two\n+2 2");
	assert.equal(readFileSync(join(d, "f"), "utf8"), "one\n2\n");
});

test("a command that cannot start leaves no file or descriptor behind", async () => {
	const count = () => [readdirSync("/proc/self/fd").length, readdirSync(out).length];
	const before = count();
	await assert.rejects(bash(`echo ${"a".repeat(200_000)}`));
	assert.deepEqual(count(), before);
});

test("the output directory must be a real directory of ours", () => {
	const d = dir();
	symlinkSync(d, join(work, "link"));
	assert.equal(oppi.ownDirectory(join(work, "link")), false);
	assert.equal(oppi.ownDirectory(join(d, "new")), true);
	chmodSync(d, 0o777);
	assert.equal(oppi.ownDirectory(d), true);
	assert.equal(statSync(d).mode & 0o022, 0);
	if (process.getuid() === 0) {
		chownSync(d, 65534, 65534);
		assert.equal(oppi.ownDirectory(d), false);
	}
});

test("live output only in the TUI", async () => {
	const updates = [];
	const onUpdate = (u) => updates.push(u.content[0]?.text ?? "");
	await bash("echo one; sleep 0.4", {}, { onUpdate });
	assert.equal(updates.length, 0);
	await bash("echo one; sleep 0.4", {}, { onUpdate, mode: "tui" });
	assert.ok(updates.some((u) => u.includes("one")));
});

test("shellCommandPrefix and shellPath are honored", async () => {
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	const settings = join(process.env.PI_CODING_AGENT_DIR, "settings.json");
	writeFileSync(settings, JSON.stringify({ shellCommandPrefix: "export FROM_PREFIX=yes", shellPath: "/bin/bash" }));
	try {
		assert.equal(text(await bash('echo $FROM_PREFIX "$BASH"')), "yes /bin/bash");
	} finally {
		rmSync(settings);
	}
});

test("write and edit keep mode and follow symlinks, leaving no temporary file", async () => {
	const d = dir();
	writeFileSync(join(d, "real"), "one\n", { mode: 0o755 });
	symlinkSync("real", join(d, "link"));
	symlinkSync("made", join(d, "dangling"));
	await call("write", { path: "link", content: "two\n" }, { cwd: d });
	await call("edit", { path: "link", edits: [{ oldText: "two", newText: "three" }] }, { cwd: d });
	await call("write", { path: "dangling", content: "x" }, { cwd: d });
	assert.equal(readFileSync(join(d, "real"), "utf8"), "three\n");
	assert.equal(statSync(join(d, "real")).mode & 0o777, 0o755);
	assert.equal(readlinkSync(join(d, "link")), "real");
	assert.ok(lstatSync(join(d, "dangling")).isSymbolicLink());
	assert.equal(readFileSync(join(d, "made"), "utf8"), "x");
	assert.deepEqual(readdirSync(d).sort(), ["dangling", "link", "made", "real"]);
});

test("writes keep what refers to the file: inode, extended attributes, readers", async () => {
	const d = dir();
	const f = join(d, "f");
	writeFileSync(f, "1\n");
	const setAttribute = spawnSync("python3", ["-c", "import os, sys; os.setxattr(sys.argv[1], 'user.k', b'v')", f]).status === 0;
	const { ino } = statSync(f);
	const tail = spawn("tail", ["-f", f]);
	let seen = "";
	tail.stdout.on("data", (data) => (seen += data));
	await until(() => seen === "1\n");
	await call("write", { path: "f", content: "1\n2\n" }, { cwd: d });
	await call("edit", { path: "f", edits: [{ oldText: "2\n", newText: "2\n3\n" }] }, { cwd: d });
	await until(() => seen === "1\n2\n3\n");
	tail.kill();
	assert.equal(seen, "1\n2\n3\n");
	await call("write", { path: "f", content: "s" }, { cwd: d });
	assert.deepEqual([statSync(f).ino, readFileSync(f, "utf8")], [ino, "s"]);
	if (setAttribute) assert.equal(spawnSync("python3", ["-c", "import os, sys; print(os.getxattr(sys.argv[1], 'user.k'))", f], { encoding: "utf8" }).stdout, "b'v'\n");
});

test("calls see the writes and edits issued before them in the same turn", async () => {
	const stale = [];
	for (const base of [dir(), existsSync("/dev/shm") ? mkdtempSync("/dev/shm/oppi-core-") : dir()]) {
		const at = { cwd: base };
		for (let i = 0; i < 12; i++) {
			const f = `f${i}.py`;
			const turn = async (label, change, look, expected) => {
				const [, result] = await Promise.all([change(), look()]);
				if (!text(result).startsWith(expected)) stale.push(`${label}: ${text(result)}`);
			};
			const write = (v) => () => call("write", { path: f, content: `print("${v}")\n` }, at);
			const edit = (a, b) => () => call("edit", { path: f, edits: [{ oldText: a, newText: b }] }, at);
			await turn("write+cat", write("v1"), () => bash(`cat ${f}`, {}, at), 'print("v1")');
			await turn("edit+cat", edit("v1", "v2"), () => bash(`cat ${f}`, {}, at), 'print("v2")');
			await turn("edit+read", edit("v2", "v3"), () => call("read", { path: f }, at), 'print("v3")');
			await turn("write+read", write("v4"), () => call("read", { path: f }, at), 'print("v4")');
			await turn("write+python", write("v5"), () => bash(`python3 ${f}`, {}, at), "v5");
		}
		rmSync(base, { recursive: true });
	}
	assert.deepEqual(stale, []);
});

test("waiting for writes delays nothing else and ends on abort", async () => {
	const d = dir();
	// each waits for the other, so they must run at the same time
	const meet = (mine, theirs) => bash(`touch ${mine}; for i in $(seq 200); do [ -e ${theirs} ] && exit; sleep 0.05; done; exit 1`, {}, { cwd: d });
	const results = await Promise.all([meet("a", "b"), call("write", { path: "f", content: "x" }, { cwd: d }), meet("b", "a")]);
	assert.ok(!results[0].isError && !results[2].isError);
	const { withFileMutationQueue } = await import(new URL("../../lock/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url).href);
	let let_go;
	const held = withFileMutationQueue(join(d, "slow"), () => new Promise((resolve) => (let_go = resolve)));
	const abort = new AbortController();
	const stuck = call("write", { path: "slow", content: "x" }, { cwd: d, signal: abort.signal }).catch((error) => error); // waits for `held`
	const waiting = bash("touch ran", {}, { cwd: d, signal: abort.signal });
	await sleep(200);
	abort.abort();
	assert.match(text(await waiting), /\[command aborted\]/);
	assert.ok(!existsSync(join(d, "ran")));
	assert.equal(text(await bash("echo next")), "next");
	let_go();
	await Promise.all([held, stuck]);
	assert.ok(!existsSync(join(d, "slow")), "aborted before it wrote");
});

test("parallel edits through hard links are all kept", async () => {
	const d = dir();
	writeFileSync(join(d, "a"), Array.from({ length: 40 }, (_, i) => `<${i}>`).join("\n"));
	linkSync(join(d, "a"), join(d, "b"));
	await Promise.all(Array.from({ length: 40 }, (_, i) => call("edit", { path: i % 2 ? "a" : "b", edits: [{ oldText: `<${i}>`, newText: `[${i}]` }] }, { cwd: d })));
	assert.equal(readFileSync(join(d, "a"), "utf8").match(/\[/g).length, 40);
});

test("an aborted write or edit says so only if it changed nothing", async () => {
	const d = dir();
	for (let steps = 0; steps < 40; steps++) {
		for (const [name, args] of [["write", { content: "new" }], ["edit", { edits: [{ oldText: "old", newText: "new" }] }]]) {
			writeFileSync(join(d, "f"), "old");
			const abort = new AbortController();
			const pending = call(name, { path: "f", ...args }, { cwd: d, signal: abort.signal }).then(() => "new", (error) => (assert.match(error.message, /aborted/), "old"));
			for (let i = 0; i < steps; i++) await (steps % 2 ? new Promise(setImmediate) : undefined);
			abort.abort();
			assert.equal(await pending, readFileSync(join(d, "f"), "utf8"));
		}
	}
});

test("edit leaves line endings outside the edits alone", async () => {
	const d = dir();
	const edited = async (before, ...edits) => {
		writeFileSync(join(d, "f"), before);
		await call("edit", { path: "f", edits: edits.map(([oldText, newText]) => ({ oldText, newText })) }, { cwd: d });
		return readFileSync(join(d, "f"), "utf8");
	};
	assert.equal(await edited("a\r\nb\nc\nd\n", ["b", "B"]), "a\r\nB\nc\nd\n");
	assert.equal(await edited("a\nprintf x\ry\nb\n", ["b", "B"]), "a\nprintf x\ry\nB\n");
	assert.equal(await edited("a\nprintf x\ry\nb\n", ["printf x\ry\nb", "printf x\rz\nb"]), "a\nprintf x\rz\nb\n");
	assert.equal(await edited("a\nb\r\nc\r\nd\n", ["b\nc\n", "b\nnew\nc\n"], ["d", "D"]), "a\nb\r\nnew\r\nc\r\nD\n");
	assert.equal(await edited("\uFEFFa\r\nb\r\n", ["b", "b\nc"]), "\uFEFFa\r\nb\r\nc\r\n");
	assert.equal(await edited("one\rtwo\rthree", ["two", "2\n2"]), "one\r2\r2\rthree");
	assert.equal(await edited("k\r\nx = \u201Ca\u201D  \nq\r\n", ['x = "a"', 'x = "c"']), 'k\r\nx = "c"\nq\r\n'); // Pi's fuzzy match
});

test("hard links and another user's file are written in place", async () => {
	const d = dir();
	writeFileSync(join(d, "a"), "old");
	linkSync(join(d, "a"), join(d, "b"));
	await call("write", { path: "a", content: "new" }, { cwd: d });
	await call("edit", { path: "b", edits: [{ oldText: "new", newText: "newer" }] }, { cwd: d });
	assert.equal(readFileSync(join(d, "a"), "utf8"), "newer");
	assert.equal(statSync(join(d, "a")).ino, statSync(join(d, "b")).ino);
	assert.deepEqual(readdirSync(d).sort(), ["a", "b"]);
	if (process.getuid() !== 0) return;
	writeFileSync(join(d, "theirs"), "old");
	chownSync(join(d, "theirs"), 65534, 65534);
	const { ino } = statSync(join(d, "theirs"));
	await oppi.writeInPlace(join(d, "theirs"), "new");
	const now = statSync(join(d, "theirs"));
	assert.deepEqual([now.ino, now.uid, now.gid, readFileSync(join(d, "theirs"), "utf8")], [ino, 65534, 65534, "new"]);
});

test("writes to devices go to the device", async () => {
	await oppi.writeInPlace("/dev/null", "x");
	assert.ok(statSync("/dev/null").isCharacterDevice());
});

test("a full disk leaves the old file whole", { skip: !mounted && "cannot mount tmpfs" }, async () => {
	writeFileSync(join(full, "f"), "old content\n");
	await assert.rejects(call("write", { path: "f", content: "n".repeat(200_000) }, { cwd: full }), /no space left.*not changed/i);
	const edits = [{ oldText: "old", newText: "n".repeat(200_000) }];
	await assert.rejects(call("edit", { path: "f", edits }, { cwd: full }), /no space left/i);
	assert.equal(readFileSync(join(full, "f"), "utf8"), "old content\n");
	assert.deepEqual(readdirSync(full), ["f"]);
	linkSync(join(full, "f"), join(full, "g")); // written in place, but only once it is known to fit
	await assert.rejects(call("write", { path: "f", content: "n".repeat(200_000) }, { cwd: full }), /no space left/i);
	assert.equal(readFileSync(join(full, "g"), "utf8"), "old content\n");
});

test("named pipes are refused instead of blocking the turn", async () => {
	spawnSync("mkfifo", [join(work, "pipe")]);
	await assert.rejects(call("write", { path: "pipe", content: "x" }), /named pipe/);
	await assert.rejects(call("edit", { path: "pipe", edits: [{ oldText: "a", newText: "b" }] }), /pipe/);
});

test("an edit keeps what another program adds while it is being prepared", async () => {
	writeFileSync(join(work, "grow.log"), "HEAD\n");
	const writer = spawn("bash", ["-c", "for i in $(seq 4000); do echo line$i >> grow.log; done"], { cwd: work });
	const ended = new Promise((resolve) => writer.once("exit", resolve));
	let edits = 0;
	for (let head = true; writer.exitCode === null; await new Promise((resolve) => setTimeout(resolve, 1))) {
		const [from, to] = head ? ["HEAD", "TAIL"] : ["TAIL", "HEAD"];
		await call("edit", { path: "grow.log", edits: [{ oldText: from, newText: to }] }).then(
			() => ((head = !head), edits++),
			(error) => assert.match(error.message, /being changed by something else/),
		);
	}
	await ended;
	assert.ok(edits > 0);
	assert.equal(4002 - readFileSync(join(work, "grow.log"), "utf8").split("\n").length, 0, "lines lost");
});

test("edit refuses non-UTF-8 files, and only them", async () => {
	const d = dir();
	for (const bytes of [Buffer.from("caf\xe9 x\n", "latin1"), Buffer.from([0, 255, 120])]) {
		writeFileSync(join(d, "f"), bytes);
		await assert.rejects(call("edit", { path: "f", edits: [{ oldText: "x", newText: "y" }] }, { cwd: d }), /not changed/);
		assert.deepEqual(readFileSync(join(d, "f")), bytes);
	}
	writeFileSync(join(d, "f"), "a\0b\nx\n");
	await call("edit", { path: "f", edits: [{ oldText: "x", newText: "y" }] }, { cwd: d });
	assert.equal(readFileSync(join(d, "f"), "utf8"), "a\0b\ny\n");
});

test("read accepts end_line", async () => {
	writeFileSync(join(work, "lines"), "1\n2\n3\n4\n5\n");
	assert.match(text(await call("read", { file_path: "lines", start_line: 2, end_line: 3 })), /^2\n3\n\n\[/);
	assert.match(text(await call("read", { path: "lines", end_line: -1 })), /^1\n2\n3\n4\n5/);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==", "base64");

test("read names images, and only images", async () => {
	const d = dir();
	writeFileSync(join(d, "a$&b.png"), png);
	const image = await call("read", { path: "a$&b.png" }, { cwd: d });
	assert.match(text(image), /^Image a\$&b\.png \[image\/png\]/);
	assert.equal(image.content[1].type, "image");
	writeFileSync(join(d, "t"), "Read image file [x]\n");
	assert.equal(text(await call("read", { path: "t" }, { cwd: d })), "Read image file [x]\n");
});

test("read refuses pipes and devices", async () => {
	const d = dir();
	await assert.rejects(call("read", { path: "/dev/null" }), /Cannot read \/dev\/null: it is a device/); // first: this one ends without the check
	spawnSync("mkfifo", [join(d, "pipe")]);
	await assert.rejects(call("read", { path: "pipe" }, { cwd: d }), /Cannot read pipe: it is a named pipe/);
});

test("read gives the text of a PDF, or names the package that does", async () => {
	const d = dir();
	const pdf = (content) => {
		const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>", `<</Length ${content.length}>>stream\n${content}\nendstream`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
		let body = "%PDF-1.4\n";
		const offsets = objects.map((o, i) => [body.length, (body += `${i + 1} 0 obj${o}endobj\n`)][0]);
		const xref = offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
		return `${body}xref\n0 6\n0000000000 65535 f \n${xref}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF\n`;
	};
	writeFileSync(join(d, "f.pdf"), pdf("BT /F 12 Tf 20 200 Td (Hello PDF) Tj ET"));
	writeFileSync(join(d, "empty.pdf"), pdf(""));
	writeFileSync(join(d, "bad.pdf"), "%PDF-1.4\n\0garbage");
	const { PATH } = process.env;
	process.env.PATH = d;
	try {
		await assert.rejects(call("read", { path: "f.pdf" }, { cwd: d }), /it is a PDF, and pdftotext.*not installed.*poppler-utils/);
	} finally {
		process.env.PATH = PATH;
	}
	if (!has("pdftotext")) return;
	assert.match(text(await call("read", { path: "f.pdf" }, { cwd: d })), /^--- page 1 of 1 ---\n\s*Hello PDF/);
	assert.match(text(await call("read", { path: "empty.pdf" }, { cwd: d })), /PDF with 1 page and no text in it.*pdftoppm/);
	await assert.rejects(call("read", { path: "bad.pdf" }, { cwd: d }), /pdftotext failed/);
});

test("renderers see the aliased argument names", async () => {
	const { initTheme } = await import(new URL("../../lock/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url).href);
	initTheme("dark");
	const theme = { fg: (_c, t) => t, bold: (t) => t };
	const rendered = tools.bash.renderCall({ cmd: "echo hi" }, theme, { args: { cmd: "echo hi" }, state: {} });
	assert.match(rendered.render(80).join("\n"), /echo hi/);
});

test("what the TUI draws can't control the terminal", async () => {
	const { initTheme } = await import(new URL("../../lock/node_modules/@earendil-works/pi-coding-agent/dist/index.js", import.meta.url).href);
	initTheme("dark");
	const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
	const d = dir();
	const evil = "a\x1b]0;title\x07b\x1b]52;c;aGk=\x1b\\c\x9d0;t\x9cd\x1b[2J\x1b[31me\x1bPq\x1b\\f\rg\x1b]0;open\nh\u202ei\x7f";
	writeFileSync(join(d, "f"), `${evil}\nold\n`);
	const safe = (component, label) => {
		const drawn = component.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, ""); // Pi's colours and links
		assert.doesNotMatch(drawn, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/, label);
		return drawn;
	};
	const calls = [["bash", { command: evil }], ["read", { file_path: evil }], ["write", { path: `${evil}.js`, content: evil }], ["write", { path: "f", content: evil }], ["edit", { path: "f", old_string: "old", new_string: evil }], ["edit", { path: evil, old_string: "old", new_string: "x" }]];
	for (const [name, args] of calls) {
		const context = { args, state: {}, cwd: d, argsComplete: true, expanded: true, outputPad: 0, invalidate() {}, isError: false };
		const component = tools[name].renderCall(args, theme, context);
		assert.match(safe(component, name), /␛\]0;title␇|edit f/);
		if (name === "edit" && args.path === "f") {
			assert.ok(await until(() => component.preview)); // Pi's preview of the file's lines
			assert.match(safe(tools.edit.renderCall(args, theme, { ...context, lastComponent: component }), "preview"), /␛\]0;title␇/);
		}
		for (const [isError, isPartial] of [[false, true], [false, false], [true, false]]) {
			const result = { content: [{ type: "text", text: evil }], details: { diff: `+1 ${evil}`, fullOutputPath: evil } };
			const before = structuredClone(result);
			const drawn = safe(tools[name].renderResult(result, { expanded: true, isPartial }, theme, { ...context, isError, lastComponent: undefined }), `${name} result`);
			if (name === "bash") assert.match(drawn, /abcdefg\s*\n\s*h/);
			assert.deepEqual(result, before);
		}
		clearInterval(context.state.interval);
	}
	// the model gets the output as it is
	assert.equal(text(await bash("printf '\\033]0;t\\007x'")), "\x1b]0;t\x07x");
});

const prompt = (options = {}, mode = "print") => {
	const systemPromptOptions = { cwd: "/w", ...options };
	assert.equal(handlers.before_agent_start({ systemPromptOptions }, { mode }), undefined);
	return systemPromptOptions;
};

test("headless and interactive prompts", () => {
	const headless = prompt().forceSystemPrompt;
	assert.doesNotMatch(headless, /You are powered by/); // Pi 1.2.0 does not say which model it is
	assert.match(prompt({ model: { id: "q", name: "Q 4", provider: "p" } }).forceSystemPrompt, /You are powered by the model Q 4 \(id: q, provider: p\)\./);
	assert.match(headless, /No one will answer questions/);
	assert.ok(headless.endsWith("Working directory: /w"));
	assert.match(headless, /\n- bash: each call runs in a fresh shell in \/w .* stopped after 300s unless .* Output over 12000 chars /);
	assert.match(headless, /\n- Start servers and long jobs in the background: nohup CMD > \/tmp\/NAME\.log 2>&1 & \./);
	assert.ok(!prompt({ selectedTools: ["read"] }).forceSystemPrompt.includes("bash"));
	for (const mode of ["tui", "rpc"]) {
		const interactive = prompt({}, mode).forceSystemPrompt;
		assert.ok(!interactive.includes("No one will answer"));
		assert.match(interactive, /without checking in/);
		assert.match(interactive, /Commit or push only when asked/);
	}
});

test("the prompt keeps what the user and other extensions add, including later", () => {
	const options = prompt({
		appendSystemPrompt: "APPENDED",
		selectedTools: ["read", "bash", "edit", "write", "todo"],
		toolSnippets: { todo: "TRACK" },
		toolGuidelines: { todo: ["GUIDE"] },
		contextFiles: [{ path: "AGENTS.md", content: "CONTEXT" }],
		skills: [{ name: "demo", description: "SKILL-DESC", filePath: "/s/SKILL.md" }],
		sections: {},
	});
	options.sections.mcp_servers = "SERVERS"; // a later before_agent_start handler
	for (const part of ["APPENDED", "- todo: TRACK", "GUIDE", "CONTEXT", "SKILL-DESC", "<mcp_servers>\nSERVERS\n</mcp_servers>"])
		assert.ok(options.forceSystemPrompt.includes(part), part);
	assert.ok(prompt({ customPrompt: "MINE" }).forceSystemPrompt.startsWith("MINE\n\n"));
});

test("the prompt survives a copy of its options, at every stage", () => {
	const options = prompt();
	assert.match({ ...options }.forceSystemPrompt, /^You are oppi/);
	handlers.agent_start({});
	assert.match({ ...options }.forceSystemPrompt, /^You are oppi/);
	// something the prompt is made of copies the options while it is rendered
	let copied;
	Object.defineProperty(options, "appendSystemPrompt", { get: () => ((copied = { ...options, appendSystemPrompt: "" }), "END") });
	assert.match(options.forceSystemPrompt, /^You are oppi[^]*END/);
	assert.equal(copied.forceSystemPrompt, undefined);
});

test("a tool activated during a run appears in its prompt", () => {
	const options = prompt({ toolSnippets: { late: "LATE-SNIPPET" }, toolGuidelines: { late: ["LATE-GUIDE"] } });
	const before = options.forceSystemPrompt;
	handlers.agent_start({});
	assert.equal(options.forceSystemPrompt, before);
	activeTools = [...activeTools, "late"];
	assert.match(options.forceSystemPrompt, /- late: LATE-SNIPPET[^]*LATE-GUIDE/);
	activeTools = activeTools.slice(0, -1);
});

test("an already replaced prompt is left alone, and a later one wins", () => {
	assert.equal(prompt({ forceSystemPrompt: "THEIRS" }).forceSystemPrompt, "THEIRS");
	const options = prompt();
	options.forceSystemPrompt = "LATER";
	assert.equal(options.forceSystemPrompt, "LATER");
});

test("writes follow a link's `..` the way the kernel does, after the symlink before it", async () => {
	const d = dir();
	mkdirSync(join(d, "proj"));
	mkdirSync(join(d, "other", "d"), { recursive: true });
	writeFileSync(join(d, "other", "f"), "target");
	writeFileSync(join(d, "proj", "f"), "UNRELATED");
	symlinkSync(join(d, "other", "d"), join(d, "proj", "sub"));
	symlinkSync("sub/../f", join(d, "proj", "l"));
	symlinkSync(`${d}/proj/sub/../made`, join(d, "proj", "dangling"));
	await oppi.writeInPlace(join(d, "proj", "l"), "new");
	await oppi.writeInPlace(join(d, "proj", "dangling"), "x");
	assert.equal(readFileSync(join(d, "proj", "f"), "utf8"), "UNRELATED");
	assert.equal(readFileSync(join(d, "other", "f"), "utf8"), "new");
	assert.equal(readFileSync(join(d, "other", "made"), "utf8"), "x");
	assert.deepEqual(readdirSync(join(d, "other")).sort(), ["d", "f", "made"]);
});
