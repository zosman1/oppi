// node --test tests/unit/single.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = specifier.startsWith("@earendil-works/") && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});
const root = mkdtempSync(join(tmpdir(), "oppi-single-"));
process.env.PI_CODING_AGENT_DIR = root;
const url = new URL("../../extension/single.ts", import.meta.url).href;
const { default: single, claim, release } = await import(url);
const dir = join(root, "oppi-open");
const others = new Set();
after(() => {
	for (const child of others) child.kill("SIGKILL");
	rmSync(root, { recursive: true, force: true });
});
beforeEach(() => rmSync(dir, { recursive: true, force: true }));

/** Another process that claims the file and stays. */
async function other(file) {
	const code = `
		const { registerHooks } = await import("node:module");
		registerHooks({ resolve: (s, c, n) => n(s, s.startsWith("@earendil-works/") ? { ...c, parentURL: ${JSON.stringify(lock)} } : c) });
		const { claim } = await import(${JSON.stringify(url)});
		console.log(JSON.stringify({ first: claim(${JSON.stringify(file)}, {})?.pid ?? null }));
		setInterval(() => {}, 1000);`;
	const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
	others.add(child);
	const said = await new Promise((done) => child.stdout.once("data", done));
	const gone = new Promise((done) => child.once("exit", done));
	return { pid: child.pid, ...JSON.parse(said), stop: () => (others.delete(child), child.kill("SIGKILL"), gone) };
}

function session(file, { mode = "tui", answers = [], leaf = "leaf1" } = {}) {
	const handlers = {};
	const commands = {};
	const log = [];
	const ctx = {
		mode,
		waitForIdle: async () => {},
		fork: async (id, options) => (log.push(["fork", id, options.position]), options.withSession(ctx)),
		newSession: async (options) => (log.push(["new"]), options.withSession(ctx)),
		switchSession: async (path, options) => (log.push(["switch", path]), options.withSession(ctx)),
		shutdown: () => log.push(["shutdown"]),
		sessionManager: { getSessionFile: () => file, getLeafId: () => leaf },
		ui: {
			text: "",
			asked: [],
			notes: [],
			getEditorText: () => ctx.ui.text,
			setEditorText: (text) => (ctx.ui.text = text),
			notify: (text) => ctx.ui.notes.push(text),
			select: async (title, options) => (ctx.ui.asked.push({ title, options }), answers.shift()),
		},
	};
	single({
		on: (name, handler) => (handlers[name] = handler),
		registerCommand: (name, command) => (commands[name] = command),
		sendUserMessage: (text) => (log.push(["send", text]), commands.branch.handler(text.replace(/^\/branch ?/, ""), ctx)),
	});
	const settle = () => new Promise((done) => setTimeout(done, 20));
	return {
		ctx, log, commands, ui: ctx.ui,
		start: async (reason = "startup") => (await handlers.session_start({ reason }, ctx), settle()),
		input: async (text, source = "interactive") => {
			const result = await handlers.input({ text, source }, ctx);
			await settle();
			return result;
		},
		compact: () => handlers.session_before_compact({}, ctx),
		stop: (reason = "quit") => handlers.session_shutdown({ reason }),
	};
}

test("a conversation open once is left alone, and its entry goes with it", async () => {
	const s = session("/s/a.jsonl");
	await s.start();
	assert.equal(await s.input("hi"), undefined);
	assert.equal(await s.compact(), undefined);
	assert.deepEqual(s.ui.asked, []);
	assert.equal(readdirSync(dir).length, 1);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(join(dir, readdirSync(dir)[0])).mode & 0o777, 0o600);
	s.stop("reload");
	assert.equal(readdirSync(dir).length, 1);
	s.stop();
	assert.deepEqual(readdirSync(dir), []);
});

test("the second one asks before anything is sent; other conversations do not matter", async () => {
	const first = await other("/s/b.jsonl");
	const free = session("/s/c.jsonl");
	await free.start();
	assert.equal(free.ui.asked.length, 0);
	free.stop();
	const s = session("/s/b.jsonl", { answers: [undefined, "Continue in a copy of it"] });
	await s.start();
	assert.match(s.ui.asked[0].title, new RegExp(`process ${first.pid}`));
	assert.deepEqual(await s.compact(), { cancel: true });
	// Esc: still open, so the next message is held back and the question comes again
	assert.deepEqual(await s.input("my message"), { action: "handled" });
	assert.equal(s.ui.asked.length, 2);
	assert.equal(s.ui.text, "my message");
	assert.deepEqual(s.log, [["send", "/branch"], ["fork", "leaf1", "at"]]);
	assert.equal(readdirSync(dir).length, 1, "the second one never registers");
	await first.stop();
});

test("the other answers", async () => {
	const first = await other("/s/d.jsonl");
	for (const [answer, log] of [["Start a new conversation", [["send", "/branch new"], ["new"]]], ["Quit here, and use the other one", [["shutdown"]]]]) {
		const s = session("/s/d.jsonl", { answers: [answer] });
		await s.start("resume");
		assert.deepEqual(s.log, log);
	}
	await first.stop();
});

test("when the other one has closed, the conversation is read again before going on", async () => {
	const first = await other("/s/e.jsonl");
	const s = session("/s/e.jsonl");
	await s.start();
	await first.stop();
	assert.deepEqual(await s.input("go on"), { action: "handled" });
	assert.deepEqual(s.log, [["send", "/branch reopen"], ["switch", "/s/e.jsonl"]]);
	assert.equal(s.ui.text, "go on");
	await s.start("resume");
	assert.equal(await s.input("go on"), undefined);
	s.stop();
});

test("the one that was first is not asked, also after /reload", async () => {
	const s = session("/s/f.jsonl");
	await s.start();
	const second = await other("/s/f.jsonl");
	assert.equal(second.first, process.pid);
	s.stop("reload");
	const again = session("/s/f.jsonl");
	await again.start("reload");
	assert.equal(await again.input("hi"), undefined);
	assert.deepEqual(again.ui.asked, []);
	again.stop();
	await second.stop();
});

test("entries of crashed processes and reused pids do not count", async () => {
	const first = await other("/s/g.jsonl");
	const [name] = readdirSync(dir);
	await first.stop();
	assert.equal(claim("/s/g.jsonl", {}), undefined);
	assert.ok(!readdirSync(dir).includes(name), "cleaned up");
	writeFileSync(join(dir, name.replace(/\d+$/, "1")), JSON.stringify({ pid: 1, start: "12345", since: "1" }));
	writeFileSync(join(dir, name.replace(/\d+$/, String(process.ppid))), "not json");
	assert.equal(claim("/s/g.jsonl", {}), undefined);
	release("/s/g.jsonl");
});

test("messages from elsewhere are held back too, without touching the draft", async () => {
	const first = await other("/s/h.jsonl");
	const s = session("/s/h.jsonl");
	await s.start();
	s.ui.text = "draft";
	assert.deepEqual(await s.input("from the phone", "extension"), { action: "handled" });
	assert.equal(s.ui.text, "draft");
	assert.match(s.ui.notes.join(), /Not sent/);
	await first.stop();
});

test("print, json and rpc runs neither ask nor register", async () => {
	const first = await other("/s/i.jsonl");
	const names = readdirSync(dir);
	for (const mode of ["print", "json", "rpc"]) {
		const s = session("/s/i.jsonl", { mode });
		await s.start();
		assert.equal(await s.input("x"), undefined);
		assert.deepEqual([s.ui.asked, Object.keys(s.commands), readdirSync(dir)], [[], [], names]);
	}
	await first.stop();
});
