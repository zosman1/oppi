import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const launcher = join(root, "bin/oppi");
const dir = mkdtempSync(join(tmpdir(), "oppi-launcher-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const fake = join(dir, "pi");
writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
const run = (args, env = {}, path = launcher) =>
	spawnSync("bash", [path, ...args], { encoding: "utf8", env: { ...process.env, OPPI_PI: fake, OPPI_MINIMAL: "", ...env } });

test("loads the core extension first", () => {
	const lines = run(["--print", "hi there"]).stdout.trim().split("\n");
	assert.equal(lines[0], "--extension");
	assert.match(lines[1], /extension\/oppi\.ts$/);
	assert.deepEqual(lines.slice(-2), ["--print", "hi there"]);
});

test("OPPI_MINIMAL loads only the core", () => {
	const out = run([], { OPPI_MINIMAL: "1" }).stdout;
	assert.equal(out.match(/--extension/g).length, 1);
});

test("pi subcommands pass through untouched", () => {
	assert.equal(run(["list"]).stdout, "list\n");
});

test("works through a relative symlink chain", () => {
	symlinkSync(launcher, join(dir, "a"));
	symlinkSync("a", join(dir, "b"));
	assert.match(run([], {}, join(dir, "b")).stdout, /extension\/oppi\.ts/);
});

test("a missing pi gives an install hint", () => {
	const r = run([], { OPPI_PI: join(dir, "nope") });
	assert.equal(r.status, 127);
	assert.match(r.stderr, /npm ci --ignore-scripts/);
});

test("remote runs the phone server's command line without needing pi", () => {
	const r = run(["remote", "--help"], { OPPI_PI: join(dir, "nope") });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /pair/);
});

const loaded = (out) => {
	const lines = out.trim().split("\n");
	return lines.filter((_, i) => lines[i - 1] === "--extension").map((path) => basename(path));
};
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

test("the command and the Pi package load the same extensions, in the same order", () => {
	const listed = manifest.pi.extensions.map((path) => basename(path));
	assert.deepEqual(loaded(run([]).stdout), listed);
	const present = readdirSync(join(root, "extension")).filter((name) => name.endsWith(".ts"));
	assert.deepEqual([...listed].sort(), present.sort(), "every extension is loaded");
});

test("extensions that depend on each other load in the right order", () => {
	const names = loaded(run([]).stdout);
	const before = (a, b) => {
		assert.ok(names.includes(`${a}.ts`) && names.includes(`${b}.ts`), `${a} and ${b} are loaded`);
		assert.ok(names.indexOf(`${a}.ts`) < names.indexOf(`${b}.ts`), `${a} before ${b}`);
	};
	assert.equal(names[0], "oppi.ts");
	before("keys", "single"); // or a mistyped /word gets its question
	before("single", "setup");
	before("keys", "setup"); // or a mistyped /word gets the provider question
	before("setup", "attach"); // or cancelling that question restores something else than was typed
	before("look", "remote");
	before("attach", "remote");
});

test("no templates from the command line or the package: they would change --print tasks", () => {
	assert.doesNotMatch(run([]).stdout, /prompt-template/);
	assert.equal(manifest.pi.prompts, undefined);
});

// A copy of bin/oppi with a stand-in for the locked pi, run with or without a terminal.
const python = spawnSync("python3", ["--version"]).status === 0;
test("the version check is only turned off for interactive runs", { skip: !python && "python3 is not installed" }, () => {
	const tree = join(dir, "tree");
	const bin = join(tree, "lock/node_modules/.bin");
	mkdirSync(join(tree, "bin"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	copyFileSync(launcher, join(tree, "bin/oppi"));
	writeFileSync(join(bin, "pi"), '#!/bin/sh\necho "skip=${PI_SKIP_VERSION_CHECK:-no}"\n');
	chmodSync(join(bin, "pi"), 0o755);
	const { PI_SKIP_VERSION_CHECK: _, OPPI_PI: __, ...env } = process.env;
	const seen = (args, tty = true, extra = {}) => {
		const command = ["bash", join(tree, "bin/oppi"), ...args];
		const r = tty
			? spawnSync("python3", ["-c", "import pty, sys; pty.spawn(sys.argv[1:])", ...command], { encoding: "utf8", env: { ...env, ...extra } })
			: spawnSync(command[0], command.slice(1), { encoding: "utf8", env: { ...env, ...extra } });
		return r.stdout.match(/skip=(\w+)/)?.[1];
	};
	for (const args of [[], ["fix -p"], ["--model", "json"], ["--mode", "text"], ["--", "-p"]]) assert.equal(seen(args), "1", args.join(" "));
	for (const args of [["-p", "hi"], ["--model", "m", "--print", "hi"], ["--mode", "json", "hi"], ["--mode", "rpc"]]) assert.equal(seen(args), "no", args.join(" "));
	assert.equal(seen(["hi"], false), "no");
	assert.equal(seen(["-p", "hi"], true, { PI_SKIP_VERSION_CHECK: "yes" }), "yes", "the user's own setting stays");
});

const pi = join(root, "lock/node_modules/.bin/pi");
test("--print sends the same request as the core extension alone", { skip: (!python && "python3 is not installed") || (!existsSync(pi) && "lock/ is not installed"), timeout: 300_000 }, async (t) => {
	const work = join(dir, "print");
	for (const name of ["home", "agent", "cwd"]) mkdirSync(join(work, name), { recursive: true });
	const port = await new Promise((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
	writeFileSync(join(work, "script.json"), "[]"); // every answer is "done"
	const requests = join(work, "requests");
	const mock = spawn("python3", [join(root, "tests/mock_llm.py"), String(port), join(work, "script.json"), requests], { stdio: "ignore" });
	t.after(() => mock.kill());
	const model = { id: "mock", contextWindow: 200000, maxTokens: 8000, input: ["text"], compat: { supportsDeveloperRole: false } };
	const provider = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "MOCK_KEY", api: "openai-completions", models: [model] };
	writeFileSync(join(work, "agent/models.json"), JSON.stringify({ providers: { mock: provider } }));
	for (let i = 0; ; i++) {
		if (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)) break;
		assert.ok(i < 100, "the mock server did not start");
		await sleep(100);
	}
	// nothing from the caller's environment: no real key, login or setting can be used
	const env = { PATH: process.env.PATH, HOME: join(work, "home"), TERM: "dumb", MOCK_KEY: "x", PI_CODING_AGENT_DIR: join(work, "agent"), PI_OFFLINE: "1" };
	const send = async (command, args, task) => {
		const child = spawn(command, [...args, "--provider", "mock", "--model", "mock", "--no-session", "--print", task], { cwd: join(work, "cwd"), env, stdio: ["ignore", "ignore", "pipe"], timeout: 280_000 });
		let errors = "";
		child.stderr.on("data", (data) => (errors += data));
		const [code] = await once(child, "close");
		assert.equal(code, 0, `${task}: ${errors}`);
	};
	const tasks = ["commit", "review", "plan", "clear", "help", "remote", "push", "add-dir"].map((name) => `/${name} src and fix it`);
	await Promise.all([send(pi, ["--extension", join(root, "extension/oppi.ts")], "PLAIN TASK"), ...tasks.map((task) => send("bash", [launcher], task))]);
	const sent = readdirSync(requests).map((name) => readFileSync(join(requests, name), "utf8"));
	assert.equal(sent.length, tasks.length + 1, "one request each");
	const plain = sent.find((body) => body.includes("PLAIN TASK"));
	for (const task of tasks) {
		const body = sent.find((body) => body.includes(task));
		assert.ok(body, `${task} reaches the model as given`);
		assert.deepEqual(JSON.parse(body), JSON.parse(plain.replaceAll("PLAIN TASK", task)), task);
	}
});

test("the installer's pinned marker is not passed on", () => {
	const env = join(dir, "env-pi");
	writeFileSync(env, '#!/bin/sh\nenv\n', { mode: 0o755 });
	const out = run(["--print", "x"], { OPPI_PI: env, OPPI_PINNED: "1" }).stdout;
	assert.match(out, /^PATH=/m);
	assert.doesNotMatch(out, /OPPI_PINNED|PI_SKIP_VERSION_CHECK/);
});
