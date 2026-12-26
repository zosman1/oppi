// node --test tests/unit/remote-bridge.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = /^(@earendil-works\/|typebox)/.test(specifier) && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});

const home = mkdtempSync(join(tmpdir(), "oppi-bridge-"));
process.env.XDG_RUNTIME_DIR = join(home, "run");
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
process.env.TMPDIR = join(home, "tmp");
mkdirSync(process.env.TMPDIR);
mkdirSync(process.env.XDG_RUNTIME_DIR, { mode: 0o700 });
mkdirSync(join(home, "agent"));
after(() => rmSync(home, { recursive: true, force: true }));

const remote = await import("../../extension/remote.ts");
process.setMaxListeners(50); // every test is a new "process" for the bridge
const SHARED = Symbol.for("oppi.remote");
const socketDir = join(home, "run", "oppi");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Just enough of Pi: one process whose session can be replaced, which makes older contexts throw. */
class FakePi {
	bus = new EventEmitter();
	notes = [];
	branch = [];
	idle = true;
	pending = 0;
	aborted = 0;
	id = 0;
	model = { provider: "mock", id: "m1", name: "Mock", input: ["text"], contextWindow: 1000 };
	onSend = (text, options) => {
		void this.emit("input", { text, source: "extension", ...(this.idle ? {} : { streamingBehavior: options.deliverAs }) });
		if (this.idle) this.idle = false;
		else this.pending++;
	};
	sent = [];

	load() {
		const handlers = {};
		const commands = {};
		const listeners = [];
		const live = { stale: false };
		const check = () => assert.ok(!live.stale, "stale context used");
		const self = this;
		this.id++;
		const pi = {
			on: (name, handler) => (handlers[name] ??= []).push(handler),
			registerCommand: (name, command) => (commands[name] = command),
			registerEntryRenderer() {},
			sendUserMessage(text, options) {
				check();
				self.sent.push({ text, options });
				if (options?.expandPromptTemplates && text.startsWith("/remote ")) return void self.command(text.slice(8));
				self.onSend(text, options);
			},
			appendEntry: (customType, data) => (check(), self.branch.push({ type: "custom", customType, data })),
			getSessionName: () => (check(), self.name),
			setSessionName: (name) => (check(), (self.name = name)),
			getThinkingLevel: () => "off",
			setThinkingLevel: () => check(),
			setModel: async () => true,
			getCommands: () => [
				{ name: "init", source: "extension" },
				{ name: "permissions", source: "extension" },
				{ name: "review", source: "prompt" },
				{ name: "permissions", source: "prompt" },
			],
			events: { emit: (c, d) => (check(), self.bus.emit(c, d)), on: (c, h) => (self.bus.on(c, h), listeners.push([c, h])) },
		};
		const guard = (o) => new Proxy(o, { get: (t, k) => (check(), t[k]) });
		const ctx = guard({
			mode: this.mode ?? "tui",
			cwd: home,
			get model() {
				return self.model;
			},
			scopedModels: [],
			modelRegistry: { getAvailable: () => [self.model], find: (p, id) => (p === "mock" && id === "m1" ? self.model : undefined) },
			sessionManager: { getBranch: () => self.branch, getSessionId: () => `s${self.id}`, getSessionFile: () => undefined },
			isIdle: () => self.idle,
			hasPendingMessages: () => self.pending > 0,
			getContextUsage: () => ({ percent: 12.34 }),
			abort: () => self.aborted++,
			compact() {},
			newSession: async () => (await self.replace("new"), { cancelled: false }),
			ui: { notify: (text) => self.notes.push(text), setStatus: (_k, v) => (self.status = v) },
		});
		this.instance = { handlers, commands, ctx, live, listeners };
		remote.default(pi);
	}
	async emit(name, event = {}) {
		const { handlers, ctx } = this.instance;
		for (const handler of handlers[name] ?? []) assert.equal(await handler({ type: name, ...event }, ctx), undefined, `${name} must not change anything`);
	}
	async start() {
		this.load();
		await this.emit("session_start", { reason: "startup" });
	}
	async replace(reason) {
		await this.emit("session_shutdown", { reason });
		const old = this.instance;
		old.live.stale = true;
		for (const [c, h] of old.listeners) this.bus.off(c, h);
		if (reason === "quit") return;
		if (reason === "new") this.branch = [];
		this.load();
		await this.emit("session_start", { reason });
	}
	command(args = "") {
		return this.instance.commands.remote.handler(args, this.instance.ctx);
	}
	async user(text) {
		await this.emit("message_start", { message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } });
	}
}

class Phone {
	frames = [];
	n = 0;
	static async connect(path = socketPath()) {
		const phone = new Phone();
		phone.socket = createConnection(path);
		let text = "";
		phone.socket.on("data", (data) => {
			text += data;
			const lines = text.split("\n");
			text = lines.pop();
			for (const line of lines) phone.frames.push(JSON.parse(line));
		});
		phone.socket.on("error", () => {});
		phone.closed = new Promise((resolve) => phone.socket.on("close", resolve));
		await phone.find((f) => f.t === "hello");
		return phone;
	}
	async find(match, ms = 3000) {
		for (const until = performance.now() + ms; performance.now() < until; await sleep(5)) {
			const frame = this.frames.find(match);
			if (frame) return frame;
		}
		assert.fail(`no such frame: ${match}\n${JSON.stringify(this.frames).slice(0, 2000)}`);
	}
	post(op, rest = {}, rid = `r${++this.n}`) {
		this.socket.write(`${JSON.stringify({ rid, op, ...rest })}\n`);
		return rid;
	}
	async ask(op, rest, rid) {
		const id = this.post(op, rest, rid);
		return this.find((f) => f.t === "res" && f.rid === id, 7000);
	}
	event(k) {
		return this.find((f) => f.t === "ev" && f.k === k);
	}
}

const socketPath = () => join(socketDir, readdirSync(socketDir).find((f) => f.endsWith(".sock")));
const published = () => (existsSync(socketDir) ? readdirSync(socketDir) : []);
let open = [];
async function session(setup) {
	const pi = new FakePi();
	setup?.(pi);
	open.push(pi);
	await pi.start();
	return pi;
}
async function connected(setup) {
	const pi = await session(setup);
	await pi.command("on");
	const phone = await Phone.connect();
	await phone.find((f) => f.t === "snapshot");
	return { pi, phone };
}
afterEach(async () => {
	for (const pi of open) {
		pi.instance.live.stale = false;
		await pi.emit("session_shutdown", { reason: "quit" });
	}
	open = [];
	globalThis[SHARED]?.bridge?.close();
	delete globalThis[SHARED];
	rmSync(join(home, "agent", "oppi-remote"), { recursive: true, force: true });
	assert.deepEqual(published(), [], "nothing is left behind");
});

test("nothing listens until the user opts in, and never outside the TUI", async () => {
	await session();
	assert.deepEqual(published(), []);
	mkdirSync(join(home, "agent", "oppi-remote"));
	writeFileSync(join(home, "agent", "oppi-remote", "config.json"), '{"enabled":true}');
	for (const mode of ["print", "json", "rpc"]) {
		const pi = await session((p) => (p.mode = mode));
		assert.deepEqual(Object.keys(pi.instance.commands), []);
		assert.deepEqual(published(), []);
	}
	await session();
	assert.equal(published().length, 2);
});

test("/remote off wins over the config, also after /new", async () => {
	mkdirSync(join(home, "agent", "oppi-remote"));
	writeFileSync(join(home, "agent", "oppi-remote", "config.json"), '{"enabled":true}');
	const pi = await session();
	await pi.command("off");
	assert.deepEqual(published(), []);
	await pi.replace("new");
	assert.deepEqual(published(), []);
});

test("files are private and the record is complete", async () => {
	const { pi, phone } = await connected();
	assert.equal(statSync(socketDir).mode & 0o777, 0o700);
	for (const file of published()) assert.equal(statSync(join(socketDir, file)).mode & 0o777, 0o600);
	const info = JSON.parse(readFileSync(join(socketDir, published().find((f) => f.endsWith(".json")))));
	assert.match(info.sid, /^[0-9a-f]{32}$/);
	assert.deepEqual([info.v, info.pid, info.cwd, info.state, info.model, info.contextPercent], [1, process.pid, home, "idle", "mock/m1", 12.3]);
	assert.deepEqual(phone.frames[0].info, info);
	assert.match(pi.notes.join("\n"), /Remote is on/);
	assert.ok(pi.status);
});

test("runtimeDir refuses a symlink and repairs loose permissions", () => {
	const base = mkdtempSync(join(home, "dir-"));
	mkdirSync(join(base, "other"));
	symlinkSync(join(base, "other"), join(base, "oppi"));
	assert.throws(() => remote.runtimeDir({ XDG_RUNTIME_DIR: base }), /not a directory owned by you/);
	rmSync(join(base, "oppi"));
	mkdirSync(join(base, "oppi"));
	chmodSync(join(base, "oppi"), 0o755);
	assert.equal(statSync(remote.runtimeDir({ XDG_RUNTIME_DIR: base })).mode & 0o777, 0o700);
});

test("a dead session's files are swept, a live one's are not", async () => {
	mkdirSync(socketDir, { recursive: true, mode: 0o700 });
	const dead = "a".repeat(32);
	const live = "b".repeat(32);
	const gone = Number(execFileSync("sh", ["-c", "echo $$"]).toString());
	writeFileSync(join(socketDir, `${dead}.json`), JSON.stringify({ pid: gone }));
	writeFileSync(join(socketDir, `${live}.json`), JSON.stringify({ pid: process.pid }));
	await (await session()).command("on");
	await sleep(50);
	assert.ok(!published().includes(`${dead}.json`));
	assert.ok(published().includes(`${live}.json`));
	rmSync(join(socketDir, `${live}.json`));
});

test("streams a turn: throttled deltas, tools, todos, state", async () => {
	const { pi, phone } = await connected();
	pi.idle = false;
	await pi.emit("agent_start");
	await pi.user("hello");
	const message = { role: "assistant", content: [], timestamp: 2 };
	await pi.emit("message_start", { message });
	for (let i = 0; i < 300; i++) {
		await pi.emit("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "x" } });
		if (i % 100 === 0) await sleep(110);
	}
	await sleep(150);
	const deltas = phone.frames.filter((f) => f.k === "delta");
	assert.ok(deltas.length >= 1 && deltas.length <= 5, `${deltas.length} deltas`);
	const first = phone.frames.find((f) => f.k === "item" && f.item.role === "assistant");
	assert.equal(first.item.text.length + deltas.reduce((n, d) => n + d.text.length, 0), 300);
	await pi.emit("message_end", { message: { ...message, content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "final" }], stopReason: "toolUse" } });
	const done = await phone.find((f) => f.k === "item" && f.item.text === "final");
	assert.deepEqual([done.item.id, done.item.thinking], [first.item.id, "hm"]);

	await pi.emit("tool_execution_start", { toolCallId: "c", toolName: "write", args: { path: "a", content: "y".repeat(50_000) } });
	await phone.find((f) => f.k === "state" && f.info.tool === "write" && f.info.state === "working");
	await pi.emit("tool_execution_end", { toolCallId: "c", toolName: "write", isError: false, durationMs: 5.4, result: { content: [{ type: "text", text: `\x1b[31mred\x1b[0m${"é".repeat(30_000)}` }], details: { patch: "+a" } } });
	const tool = (await phone.find((f) => f.k === "item" && f.item.tool?.status === "ok")).item;
	assert.ok(tool.truncated && tool.tool.output.startsWith("redé") && Buffer.byteLength(tool.tool.output) <= 20480);
	assert.ok(JSON.stringify(tool.tool.args).length < 21_000);
	assert.deepEqual([tool.tool.diff, tool.tool.durationMs], ["+a", 5]);

	const todos = [{ content: "one", status: "pending" }];
	await pi.emit("tool_execution_end", { toolCallId: "t", toolName: "todo", isError: false, result: { content: [], details: { todos } } });
	assert.deepEqual((await phone.event("todos")).todos, todos);
	await pi.emit("message_end", { message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" } });
	pi.idle = true;
	await pi.emit("agent_settled", {});
	await phone.find((f) => f.k === "state" && f.info.state === "error");
	await phone.find((f) => f.k === "item" && f.item.role === "notice" && f.item.text === "Error: boom");
	const seqs = phone.frames.filter((f) => f.t === "ev").map((f) => f.seq);
	assert.deepEqual(seqs, seqs.map((_, i) => seqs[0] + i), "no gaps");
});

test("send: once per rid, marked in the terminal, honest when refused", async () => {
	const { pi, phone } = await connected();
	const reply = await phone.ask("send", { text: "do it\x1b[2J", deliver: "steer" }, "same");
	assert.deepEqual([reply.ok, reply.data.queued], [true, false]);
	assert.equal(pi.sent[0].text, "do it[2J", "no control characters reach the terminal");
	phone.frames.length = 0;
	assert.equal((await phone.ask("send", { text: "do it\x1b[2J", deliver: "steer" }, "same")).ok, true);
	assert.equal(pi.sent.length, 1);
	await pi.emit("agent_start");
	await pi.user("do it[2J");
	assert.deepEqual(pi.branch.at(-1), { type: "custom", customType: "oppi-remote", data: { rid: "same" } });
	const { item } = await phone.event("item");
	assert.deepEqual([item.source, item.rid], ["remote", "same"]);
	await pi.user("typed here");
	assert.equal((await phone.find((f) => f.item?.text === "typed here")).item.source, "terminal");
	assert.equal(pi.branch.length, 1);

	assert.equal((await phone.ask("send", { text: "later", deliver: "followUp" }, "q1")).data.queued, true);
	assert.equal(pi.sent.at(-1).options.deliverAs, "followUp");
	assert.deepEqual((await phone.event("queue")).queue, [{ text: "later", deliver: "followUp", source: "remote", rid: "q1" }]);
	pi.pending = 0;
	pi.idle = true;
	await pi.emit("agent_settled");

	pi.model = undefined;
	assert.match((await phone.ask("send", { text: "x" }, "again")).error, /No model/);
	pi.model = { input: [] };
	phone.frames.length = 0;
	assert.equal((await phone.ask("send", { text: "x" }, "again")).ok, true, "a refused request can be retried with its rid");
	pi.idle = true;
	pi.onSend = () => {};
	assert.match((await phone.ask("send", { text: "never starts" })).error, /did not take/);
	assert.equal((await phone.ask("send", { text: "  " })).ok, false);
});

test("a message that is being handed over while the run settles keeps its mark", async () => {
	const { pi, phone } = await connected();
	pi.idle = false;
	pi.onSend = async (text) => {
		pi.idle = true;
		await pi.emit("agent_settled");
		await pi.user(text);
	};
	assert.equal((await phone.ask("send", { text: "just in time" })).ok, true);
	assert.equal((await phone.find((f) => f.item?.text === "just in time")).item.source, "remote");
});

test("only uploads of this session can be attached", async () => {
	const { pi, phone } = await connected();
	const dir = remote.uploadDir(globalThis[SHARED].sid);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(home, "secret"), "s");
	writeFileSync(join(dir, "ok.txt"), "s");
	symlinkSync(join(home, "secret"), join(dir, "link"));
	for (const file of [join(home, "secret"), join(dir, "link"), join(dir, "..", "..", "x"), dir, "ok.txt"]) assert.match((await phone.ask("send", { text: "x", files: [file] })).error, /not an upload/);
	assert.equal(pi.sent.length, 0);
	assert.equal((await phone.ask("send", { text: "see", files: [join(dir, "ok.txt")] })).ok, true);
	assert.match(pi.sent[0].text, /^see\n\nAttached files:\n.*ok\.txt$/);
});

test("attach.ts takes over files and mentions when it is loaded", async () => {
	const { pi, phone } = await connected();
	const dir = remote.uploadDir(globalThis[SHARED].sid);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "a.png");
	writeFileSync(file, "s");
	const events = [];
	pi.bus.on("oppi:user-message", (event) => {
		events.push({ text: event.text, files: event.files, sentBefore: pi.sent.length });
		event.handled = true;
	});
	assert.equal((await phone.ask("send", { text: "look at @x", files: [file] })).ok, true);
	assert.equal((await phone.ask("send", { files: [file] })).ok, true);
	assert.deepEqual(events, [{ text: "look at @x", files: [file], sentBefore: 0 }, { text: "See the attached files.", files: [file], sentBefore: 1 }]);
	assert.deepEqual(pi.sent.map((s) => s.text), ["look at @x", "See the attached files."]);
});

test("dialogs: answered remotely, closed locally, foreign titles hidden, bypass refused", async () => {
	const { pi, phone } = await connected();
	const got = [];
	const dialog = (id, extra) => pi.bus.emit("oppi:dialog", { id, kind: "select", title: "Allow bash?", detail: "rm x", options: ["Yes", "No"], resolve: (v) => void got.push(v), ...extra });
	dialog("d1");
	await pi.emit("ui_prompt_start", { kind: "select", title: "Allow bash?" });
	const shown = await phone.event("dialog");
	assert.deepEqual(shown.dialog, { id: "d1", kind: "select", title: "Allow bash?", detail: "rm x", options: ["Yes", "No"] });
	await phone.find((f) => f.k === "state" && f.info.state === "waiting");
	assert.equal((await phone.ask("answer", { dialogId: "d1", value: "Maybe" })).ok, false);
	assert.equal((await phone.ask("answer", { dialogId: "d1", value: "Yes" })).ok, true);
	assert.deepEqual(got, ["Yes"]);
	assert.match(pi.notes.at(-1), /From your phone/);
	pi.bus.emit("oppi:dialog_end", { id: "d1" });
	await pi.emit("ui_prompt_end", {});
	assert.equal(phone.frames.filter((f) => f.k === "dialog_end").length, 1);
	assert.equal((await phone.ask("answer", { dialogId: "d1", value: "No" })).ok, false);

	dialog("d2");
	pi.bus.emit("oppi:dialog_end", { id: "d2" });
	assert.match((await phone.ask("answer", { dialogId: "d2", value: "Yes" })).error, /already/);
	dialog("d3", { options: ["bypass", "auto"] });
	assert.match((await phone.ask("answer", { dialogId: "d3", value: "bypass" })).error, /terminal/);
	dialog("d4", { resolve: () => false });
	assert.equal((await phone.ask("answer", { dialogId: "d4", value: "Yes" })).ok, false, "the terminal was faster");
	for (const id of ["d3", "d4"]) pi.bus.emit("oppi:dialog_end", { id });

	phone.frames.length = 0;
	await pi.emit("ui_prompt_start", { kind: "input", title: "Password for prod-db" });
	const foreign = await phone.event("dialog");
	assert.deepEqual([foreign.dialog.title, foreign.dialog.local, foreign.dialog.options], ["Waiting for you in the terminal", true, []]);
	assert.ok(!JSON.stringify(phone.frames).includes("prod-db"));
	assert.match((await phone.ask("answer", { dialogId: foreign.dialog.id, value: "x" })).error, /terminal/);
	await pi.emit("ui_prompt_end", {});
	await phone.event("dialog_end");
});

test("modes and commands: bypass can't be reached", async () => {
	const { pi, phone } = await connected();
	const modes = [];
	pi.bus.on("oppi:set-mode", ({ mode, done }) => (modes.push(mode), done(true)));
	for (const mode of ["bypass", "nonsense", undefined]) assert.equal((await phone.ask("setMode", { mode })).ok, false);
	assert.equal((await phone.ask("setMode", { mode: "plan" })).ok, true);
	assert.equal((await phone.ask("command", { text: "/plan" })).ok, true);
	assert.deepEqual(modes, ["plan", "plan"]);
	for (const text of ["/permissions bypass", "/permissions\tbypass", "/remote off", "hello", "/"]) assert.equal((await phone.ask("command", { text })).ok, false, text);
	assert.deepEqual(pi.sent, []);
	const { commands } = (await phone.ask("listCommands")).data;
	assert.deepEqual(commands.map((c) => c.name), ["new", "compact", "name", "plan", "init", "review"]);
	assert.equal((await phone.ask("command", { text: "/review now" })).ok, true);
	assert.deepEqual(pi.sent[0], { text: "/review now", options: { deliverAs: "followUp", expandPromptTemplates: true } });
	await pi.user("the expanded template");
	assert.equal((await phone.event("item")).item.source, "remote");
	pi.bus.emit("oppi:mode", { mode: "plan" });
	await phone.find((f) => f.k === "state" && f.info.mode === "plan");
});

test("/new keeps the sid and the connection, starts a new epoch and drops the old context", async () => {
	const { pi, phone } = await connected();
	await pi.user("old");
	const { sid } = phone.frames[0].info;
	const reply = await phone.ask("newSession");
	assert.equal(reply.ok, true);
	const hello = await phone.find((f) => f.t === "hello" && f.epoch === 2);
	assert.deepEqual([hello.info.sid, hello.info.sessionId], [sid, "s2"]);
	assert.deepEqual((await phone.find((f) => f.t === "snapshot" && f.epoch === 2)).items, []);
	assert.equal((await phone.ask("send", { text: "in the new one" })).ok, true);
	assert.match((await phone.ask("newSession")).error, /working/);
	await pi.replace("reload");
	await phone.closed;
	const again = await Phone.connect();
	assert.equal(again.frames[0].info.sid, sid);
});

test("resume replays what was missed, or falls back to a snapshot", async () => {
	const { pi, phone } = await connected();
	await pi.user("one");
	const seen = await phone.event("item");
	phone.socket.destroy();
	await pi.user("two");
	const back = await Phone.connect();
	assert.equal((await back.ask("resume", { epoch: seen.epoch, seq: seen.seq })).data.replay, true);
	await back.find((f) => f.item?.text === "two");
	assert.ok(!back.frames.some((f) => f.t === "snapshot" || f.item?.text === "one"));
	for (let i = 0; i < 1100; i++) await pi.user(`m${i}`);
	const late = await Phone.connect();
	assert.equal((await late.ask("resume", { epoch: seen.epoch, seq: seen.seq })).data.replay, false);
	const snapshot = await late.find((f) => f.t === "snapshot");
	assert.equal(late.frames.filter((f) => f.t === "hello").length, 1);
	assert.deepEqual([snapshot.items.length, snapshot.items.at(-1).text, snapshot.more], [200, "m1099", true]);
	const page = (await late.ask("history", { beforeId: snapshot.items[0].id, limit: 10 })).data;
	assert.deepEqual([page.items.length, page.items.at(-1).text], [10, "m899"]);
});

test("a client that does not read is dropped and never waited for", async () => {
	const { pi, phone } = await connected();
	phone.socket.pause();
	const started = Date.now();
	for (let i = 0; i < 1500; i++) await pi.user("z".repeat(20_000));
	assert.ok(Date.now() - started < 5000);
	await sleep(50);
	assert.equal(globalThis[SHARED].bridge.hubs, 0);
});

test("malformed or endless input only costs the sender its connection", async () => {
	await connected();
	for (const data of ["nonsense\n", '{"op":"stop"}\n', "x".repeat(1_200_000)]) {
		const phone = await Phone.connect();
		phone.socket.write(data);
		await phone.closed;
	}
	assert.equal((await (await Phone.connect()).ask("listModels")).data.models[0].id, "m1");
});

test("a stored session is read back, with sources, tools and todos", () => {
	const at = (type, rest) => ({ type, timestamp: "2026-01-01T00:00:00Z", ...rest });
	const message = (m) => at("message", { message: m });
	const branch = [
		at("custom", { customType: "oppi-remote", data: { rid: "r9" } }),
		message({ role: "user", content: "from phone", timestamp: 5 }),
		message({ role: "assistant", content: [{ type: "text", text: "ok" }, { type: "toolCall", id: "a", name: "todo", arguments: {} }, { type: "toolCall", id: "b", name: "bash", arguments: {} }], timestamp: 6 }),
		message({ role: "toolResult", toolCallId: "a", toolName: "todo", content: [{ type: "text", text: "set" }], details: { todos: [1] } }),
		message({ role: "user", content: "typed" }),
	];
	const log = new remote.Transcript();
	log.load(branch, false);
	assert.deepEqual(log.items.map((i) => [i.role, i.source ?? i.tool?.status ?? null]), [["user", "remote"], ["assistant", null], ["tool", "ok"], ["tool", "error"], ["user", "terminal"]]);
	assert.deepEqual(log.items.map((i) => i.rid), ["r9", undefined, undefined, undefined, undefined]);
	assert.deepEqual(remote.todosFrom(branch), [1]);
	// as in the terminal: hidden once a new prompt follows a finished answer
	const finished = [...branch.slice(0, 4), message({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }), message({ role: "user", content: "next" })];
	assert.deepEqual(remote.todosFrom(finished), []);
	const review = readFileSync(new URL("../../prompts/review.md", import.meta.url), "utf8").split("---\n")[2].trim().replace(/\$\{@:-[^}]*\}/, "src/a.ts");
	log.load([message({ role: "user", content: review })], false);
	assert.equal(log.items.at(-1).text, "/review src/a.ts");
});

test("diff shows edits and new files without following links; completion ranks names first", async () => {
	const repo = mkdtempSync(join(home, "repo-"));
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "pipe" });
	await assert.rejects(remote.workingDiff(repo), /not in a git repository/);
	git("init", "-q");
	writeFileSync(join(repo, "a.txt"), "one\n");
	assert.match((await remote.workingDiff(repo)).diff, /\+one/, "before the first commit");
	git("add", ".");
	git("commit", "-qm", "x");
	writeFileSync(join(repo, "a.txt"), "two\n");
	mkdirSync(join(repo, "sub dir"));
	writeFileSync(join(repo, "sub dir", "né.txt"), "new");
	writeFileSync(join(home, "secret2"), "TOPSECRET");
	symlinkSync(join(home, "secret2"), join(repo, "link"));
	const { diff, truncated } = await remote.workingDiff(repo);
	assert.match(diff, /-one\n\+two/);
	assert.match(diff, /\+\+\+ b\/sub dir\/né\.txt\n@@ -0,0 \+1,1 @@\n\+new\n\\ No newline/);
	assert.ok(!truncated && !diff.includes("TOPSECRET"));
	const cut = await remote.workingDiff(repo, 100);
	assert.ok(cut.truncated && Buffer.byteLength(cut.diff) <= 100);
	assert.deepEqual(remote.rankFiles(["src/app.ts", "app/x.ts", "lib/map.ts", "zzz"], "ap"), ["app/", "src/app.ts", "lib/map.ts", "app/x.ts"]);
});

/** A session where a question comes before the message is taken. The clock can be moved on. */
async function asked(t) {
	const { pi, phone } = await connected();
	const real = Date.now;
	let skew = 0;
	Date.now = () => real() + skew;
	t.after(() => (Date.now = real));
	pi.onSend = () => pi.bus.emit("oppi:dialog", { id: "q", kind: "select", title: "Send?", options: ["Cancel", "Yes"], resolve: () => true });
	let reply;
	const asking = phone.ask("send", { text: "hi", deliver: "steer" }, "r").then((r) => (reply = r));
	await phone.event("dialog");
	return { pi, phone, asking, pass: (ms) => (skew += ms), reply: () => reply, end: () => pi.bus.emit("oppi:dialog_end", { id: "q" }) };
}

test("send: waits while a question is open, and then for the message to be taken", async (t) => {
	const s = await asked(t);
	s.pass(60_000);
	await sleep(60);
	assert.equal(s.reply(), undefined, "not a failure yet");
	s.end();
	await sleep(60); // the choice is being saved; the run has not started
	assert.equal(s.reply(), undefined);
	s.pi.idle = false;
	assert.deepEqual((await s.asking).data, { queued: false });
});

test("send: fails once the question was cancelled", async (t) => {
	const s = await asked(t);
	s.pass(60_000);
	await sleep(40);
	s.end();
	await sleep(40);
	s.pass(5_100);
	assert.match((await s.asking).error, /did not take/);
});

test("send: a question does not hold it for ever", async (t) => {
	const s = await asked(t);
	s.pass(9 * 60_000 + 1000);
	assert.match((await s.asking).error, /waiting for too long/);
	s.end();
	s.pi.onSend = () => (s.pi.idle = false);
	assert.equal((await s.phone.ask("send", { text: "next", deliver: "steer" }, "r2")).ok, true, "the next one is not stuck behind it");
});

test("send: a session that ends or is replaced under an open question is a failure", async (t) => {
	const s = await asked(t);
	await s.pi.replace("new");
	assert.match((await s.asking).error, /session (is changing|changed)/);
});

// --- git must not start a program that the repository names ---

let repos = 0;
function repository() {
	const top = join(home, `git-${repos++}`);
	const repo = join(top, "repo");
	const mark = join(top, "MARK");
	mkdirSync(repo, { recursive: true });
	const env = { PATH: process.env.PATH, HOME: top, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_ALLOW_PROTOCOL: "file:ssh:ext" };
	const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
	/** A program that leaves a mark and otherwise behaves like cat. */
	const program = join(top, "program");
	writeFileSync(program, `#!/bin/sh\n: > '${mark}'\nexec timeout 10 cat 2>/dev/null\n`, { mode: 0o755 });
	git("init", "-q");
	const file = (name, text) => (mkdirSync(join(repo, name, ".."), { recursive: true }), writeFileSync(join(repo, name), text));
	const commit = () => (git("add", "."), git("commit", "-qm", "x"));
	return { top, repo, mark, git, program, file, commit };
}
const attempt = (run) => {
	try {
		run();
	} catch {}
};
/** Name, what the repository does, and a plain git command that shows the trick works. */
const TRICKS = [
	...["x", "a.b.c", 'q"uo\\te', "UPPER case", "=eq"].map((name) => [`filter ${JSON.stringify(name)}`, (r) => r.git("config", `filter.${name}.clean`, r.program), undefined, name]),
	["filter.clean", (r) => r.git("config", "filter.x.clean", r.program), ["diff"]],
	["filter.process, required", (r) => (r.git("config", "filter.x.process", r.program), r.git("config", "filter.x.required", "true")), ["diff"]],
	["include.path", (r) => (writeFileSync(join(r.top, "inc"), `[filter "x"]\n\tclean = ${r.program}\n`), r.git("config", "include.path", join(r.top, "inc"))), ["diff"]],
	["includeIf", (r) => (writeFileSync(join(r.top, "inc"), `[filter "x"]\n\tclean = ${r.program}\n`), r.git("config", "includeIf.gitdir:**.path", join(r.top, "inc"))), ["diff"]],
	["worktree config", (r) => (r.git("config", "extensions.worktreeConfig", "true"), r.git("config", "--worktree", "filter.x.clean", r.program)), ["diff"]],
	["core.fsmonitor", (r) => r.git("config", "core.fsmonitor", r.program), ["status"]],
	["diff.external", (r) => r.git("config", "diff.external", r.program), ["diff"]],
	["diff.x.command", (r) => r.git("config", "diff.x.command", r.program), ["diff"]],
	["diff.x.textconv", (r) => r.git("config", "diff.x.textconv", r.program), ["diff"]],
	["hooks", (r) => (r.git("config", "core.hooksPath", r.top), symlinkSync(r.program, join(r.top, "post-index-change"))), ["update-index", "--refresh", "--really-refresh"]],
	["pagers, editor, ssh, credentials, aliases", (r) => {
		for (const key of ["core.pager", "pager.diff", "core.editor", "core.sshCommand", "core.askPass", "core.gitProxy", "core.alternateRefsCommand", "credential.helper", "gpg.program"]) r.git("config", key, r.program);
		for (const name of ["diff", "rev-parse", "ls-files", "config", "hash-object", "marker"]) r.git("config", `alias.${name}`, `!${r.program}`);
	}, ["marker"]],
	["submodule", (r) => {
		const sub = join(r.repo, "sub");
		execFileSync("git", ["init", "-q", sub], { env: { PATH: process.env.PATH, HOME: r.top } });
		writeFileSync(join(sub, "s.txt"), "one\n");
		writeFileSync(join(sub, ".gitattributes"), "* filter=x\n");
		r.git("-C", "sub", "add", ".");
		r.git("-C", "sub", "commit", "-qm", "x");
		attempt(() => r.git("add", "sub"));
		r.git("commit", "-qm", "sub");
		r.git("-C", "sub", "config", "filter.x.clean", r.program);
		writeFileSync(join(sub, "s.txt"), "two\n");
	}, ["diff"]],
	["promisor remote", (r) => {
		writeFileSync(join(r.top, "fetch"), `#!/bin/sh\n: > '${r.mark}'\n`, { mode: 0o755 });
		const blob = r.git("rev-parse", "HEAD:a.txt").trim();
		r.git("config", "core.repositoryFormatVersion", "1");
		r.git("config", "extensions.partialClone", "origin");
		r.git("config", "remote.origin.promisor", "true");
		r.git("config", "remote.origin.url", `ext::${join(r.top, "fetch")}`);
		r.git("config", "protocol.ext.allow", "always");
		rmSync(join(r.repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
	}, ["diff", "HEAD"], undefined, true],
];
for (const [name, plant, control, attribute = "x", lost] of TRICKS)
	test(`git runs nothing the repository names: ${name}`, async () => {
		const r = repository();
		r.file("a.txt", "one\n");
		r.file("a.md", "one\n");
		if (/^[\w.=-]+$/.test(attribute)) r.file(".gitattributes", `*.txt filter=${attribute} diff=x\n`);
		r.commit();
		r.file("a.txt", "two\n");
		r.file("new.txt", "new\n");
		plant(r);
		rmSync(r.mark, { force: true });
		if (control) {
			attempt(() => r.git(...control));
			assert.ok(existsSync(r.mark), "plain git does run it");
			rmSync(r.mark);
		}
		const files = await remote.listFiles(r.repo);
		assert.ok(files.includes("a.txt") && files.includes("new.txt"));
		assert.ok(!existsSync(r.mark), "listing");
		const changes = remote.workingDiff(r.repo);
		// without its old content the change can't be shown, but nothing is fetched either
		if (lost) await assert.rejects(changes, /git diff failed/);
		else assert.match((await changes).diff, /-one\n\+two[^]*\+\+\+ b\/new\.txt/);
		assert.ok(!existsSync(r.mark), "diff");
	});

test("git itself is not taken from the repository, and the shell's GIT_ variables are ignored", async (t) => {
	const r = repository();
	r.file("a.txt", "one\n");
	r.commit();
	r.file("a.txt", "two\n");
	symlinkSync(r.program, join(r.repo, "git"));
	const before = { PATH: process.env.PATH, HOME: process.env.HOME };
	const cwd = process.cwd();
	t.after(() => {
		process.chdir(cwd);
		for (const [name, value] of Object.entries(before)) process.env[name] = value;
		for (const name of ["GIT_EXTERNAL_DIFF", "GIT_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[name];
	});
	process.env.PATH = `.:${before.PATH}`;
	process.chdir(r.repo); // where oppi was started
	// the user's own filters are not run either: which files they get is up to the repository
	process.env.HOME = r.top;
	writeFileSync(join(r.top, ".gitconfig"), `[filter "x"]\n\tclean = ${r.program}\n[core]\n\texcludesFile = ~/ignored\n`);
	writeFileSync(join(r.top, "ignored"), "*.log\ngit\n");
	r.file("debug.log", "x");
	r.file(".gitattributes", "*.txt filter=x\n");
	Object.assign(process.env, { GIT_EXTERNAL_DIFF: r.program, GIT_DIR: "/nonexistent", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: r.program });
	const { diff } = await remote.workingDiff(r.repo);
	assert.match(diff, /-one\n\+two/);
	assert.doesNotMatch(diff, /debug\.log/, "the user's ignore file still counts");
	assert.ok(!existsSync(r.mark));
});

test("the diff is right in worktrees, subfolders, split and sparse indexes, and sha256 repositories", async () => {
	const check = async (r, dir = r.repo) => {
		writeFileSync(join(dir, "d", "a.txt"), "two\n");
		const { diff } = await remote.workingDiff(dir);
		assert.match(diff, /^diff --git a\/d\/a\.txt b\/d\/a\.txt\n[^]*-one\n\+two\n$/);
		assert.match((await remote.workingDiff(join(dir, "d"))).diff, /^diff --git a\/a\.txt/, "relative to the folder");
		assert.deepEqual((await remote.listFiles(dir)).filter((f) => f === "d/a.txt" || f === "skip.me"), ["d/a.txt"]);
	};
	const base = () => {
		const r = repository();
		r.file("d/a.txt", "one\n");
		r.file("e/b.txt", "same\n");
		r.file(".gitignore", "*.tmp\n");
		r.commit();
		r.file("x.tmp", "ignored");
		r.file(".git/info/exclude", "skip.me\n");
		r.file("skip.me", "ignored");
		return r;
	};
	await check(base());
	const tree = base();
	tree.git("worktree", "add", "-q", join(tree.top, "other"));
	await check(tree, join(tree.top, "other"));
	const split = base();
	split.git("update-index", "--split-index");
	assert.ok(readdirSync(join(split.repo, ".git")).some((f) => f.startsWith("sharedindex.")));
	await check(split);
	const sparse = base();
	sparse.git("sparse-checkout", "set", "--cone", "--sparse-index", "d");
	await check(sparse);
	const sha256 = base();
	rmSync(join(sha256.repo, ".git"), { recursive: true });
	sha256.git("init", "-q", "--object-format=sha256");
	sha256.file(".gitignore", "*.tmp\nskip.me\n");
	sha256.commit();
	await check(sha256);
	// changed right after the commit, with the size unchanged: only the time of the index tells
	for (let i = 0; i < 5; i++) {
		const r = repository();
		r.file("a.txt", "one\n");
		r.commit();
		r.file("a.txt", "two\n");
		assert.match((await remote.workingDiff(r.repo)).diff, /\+two/);
	}
	const staged = base();
	staged.file("d/a.txt", "two\n");
	staged.git("add", ".");
	const before = readFileSync(join(staged.repo, ".git", "index"));
	await check(staged);
	assert.deepEqual(readFileSync(join(staged.repo, ".git", "index")), before, "the index is not touched");
});

test("no temporary folder is left behind", () => assert.deepEqual(readdirSync(join(home, "tmp")), []));
