// node --test tests/unit/push.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = /^(@earendil-works\/|typebox)/.test(specifier) && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});
const push = await import("../../extension/push.ts");

// A fake ntfy server. `reply` decides each answer.
let server;
let base;
let requests = [];
let reply;
const saved = { dir: process.env.PI_CODING_AGENT_DIR, push: process.env.OPPI_PUSH };
let dir;

before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			requests.push({ method: req.method, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
			reply(req, res);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
	server.closeAllConnections();
	server.close();
	for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.dir], ["OPPI_PUSH", saved.push]]) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});
beforeEach(() => {
	requests = [];
	reply = (_req, res) => res.end("{}");
	dir = mkdtempSync(join(tmpdir(), "oppi-push-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	delete process.env.OPPI_PUSH;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const TOKEN = "tk_secret";
const SECRET = "rm -rf /home/me/secret-project";
const file = () => join(dir, "oppi-push.json");
const configure = (extra = {}) => writeFileSync(file(), JSON.stringify({ server: base, topic: "topic-1", ...extra }), { mode: 0o600 });
const readBack = () => JSON.parse(readFileSync(file(), "utf8"));

function load(mode = "tui", answers = []) {
	const handlers = {};
	const commands = {};
	const notes = [];
	const dialogs = [];
	push.default({ on: (name, handler) => (handlers[name] = handler), registerCommand: (name, command) => (commands[name] = command) });
	const answer = async (title, detail) => {
		dialogs.push({ title, detail });
		const next = answers.shift();
		return typeof next === "function" ? next(detail) : next;
	};
	const ctx = {
		mode,
		cwd: "/home/me/secret-project",
		sessionManager: { getSessionId: () => "019b5000-1234-7abc-8def-0123456789ab" },
		ui: { notify: (text, type) => notes.push({ text, type }), select: answer, input: answer },
	};
	const emit = (name, event = {}) => handlers[name]?.(event, ctx);
	emit("session_start", { reason: "startup" });
	return { handlers, commands, notes, dialogs, emit, run: (args) => commands.push.handler(args, ctx) };
}

const end = (stopReason = "stop") => ({ messages: [{ role: "user", content: SECRET }, { role: "assistant", stopReason, errorMessage: SECRET, content: [] }] });
/** A run that took `seconds` by the clock. */
function run({ emit }, { seconds = 61, aborted = false, stopReason = "stop" } = {}) {
	const now = Date.now;
	try {
		emit("agent_start");
		emit("agent_end", end(stopReason));
		Date.now = () => now() + seconds * 1000;
		emit("agent_settled", { aborted });
	} finally {
		Date.now = now;
	}
}
async function until(check) {
	for (let i = 0; i < 200 && !check(); i++) await sleep(10);
	assert.ok(check(), "timed out");
}
const quiet = async (ms = 80) => {
	await sleep(ms);
	assert.deepEqual(requests, []);
};

test("inert outside the TUI", async () => {
	configure({ waitSeconds: 0, minRunSeconds: 0 });
	for (const mode of ["print", "json", "rpc"]) {
		const session = load(mode);
		assert.deepEqual(session.commands, {});
		run(session);
		session.emit("agent_start");
		session.emit("ui_prompt_start", { title: SECRET });
	}
	await quiet();
});

test("nothing is sent without a config, when off, when invalid, or with OPPI_PUSH=0", async () => {
	run(load());
	configure({ enabled: false });
	run(load());
	configure({ topic: "a/b" });
	run(load());
	configure();
	process.env.OPPI_PUSH = "0";
	const session = load();
	run(session);
	await session.run("test");
	await session.run("setup");
	assert.equal(session.dialogs.length, 0);
	await session.run("");
	assert.match(session.notes.at(-1).text, /OPPI_PUSH=0/);
	await quiet();
});

test("a finished run is one JSON POST to the server root, without any session content", async () => {
	configure({ token: TOKEN, click: "https://me.example/term" });
	run(load());
	await until(() => requests.length);
	const [request] = requests;
	assert.equal(request.method, "POST");
	assert.equal(request.url, "/");
	assert.equal(request.headers["content-type"], "application/json");
	assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
	assert.deepEqual(request.body, {
		topic: "topic-1",
		title: "oppi",
		message: `Finished on ${hostname()} (session 019b5000-1234)`,
		tags: ["white_check_mark"],
		priority: 3,
		click: "https://me.example/term",
	});
});

test("short and aborted runs send nothing; failed runs do", async () => {
	configure();
	const session = load();
	run(session, { seconds: 59 });
	run(session, { aborted: true });
	run(session, { aborted: true, stopReason: "error" });
	await quiet();
	run(session, { seconds: 1, stopReason: "error" });
	await until(() => requests.length);
	assert.match(requests[0].body.message, /^Stopped with an error/);
	assert.ok(!JSON.stringify(requests).includes("secret-project"));
});

test("a retry that succeeds is not a failure, and the run counts from its first start", async () => {
	configure();
	const { emit } = load();
	const now = Date.now;
	try {
		emit("agent_start");
		emit("agent_end", end("error"));
		Date.now = () => now() + 61_000;
		emit("agent_start");
		emit("agent_end", end());
		emit("agent_settled", { aborted: false });
	} finally {
		Date.now = now;
	}
	await until(() => requests.length);
	assert.match(requests[0].body.message, /^Finished/);
});

test("an unanswered question alerts once, without its title", async () => {
	configure({ waitSeconds: 0.05 });
	const { emit } = load();
	emit("agent_start");
	emit("ui_prompt_start", { kind: "select", title: SECRET });
	await until(() => requests.length);
	await sleep(80);
	assert.equal(requests.length, 1);
	assert.match(requests[0].body.message, /^Waiting for your answer/);
	assert.ok(!JSON.stringify(requests).includes("secret-project"));
});

test("no waiting alert when answered, idle, settled, shut down or turned off in time", async () => {
	configure({ waitSeconds: 0.05 });
	const idle = load();
	idle.emit("ui_prompt_start", {});
	for (const event of ["ui_prompt_end", "agent_settled", "session_shutdown"]) {
		const { emit } = load();
		emit("agent_start");
		emit("ui_prompt_start", {});
		emit(event, { aborted: false });
	}
	const { emit } = load();
	emit("agent_start");
	emit("ui_prompt_start", {});
	configure({ waitSeconds: 0.05, enabled: false });
	await quiet(150);
});

test("a webhook gets the bare fields; the project name is opt-in", async () => {
	writeFileSync(file(), JSON.stringify({ type: "webhook", url: `${base}/hook?key=1`, includeProject: true }));
	run(load());
	await until(() => requests.length);
	assert.equal(requests[0].url, "/hook?key=1");
	assert.deepEqual(requests[0].body, { event: "finished", host: hostname(), session: "019b5000-1234", project: "secret-project" });
});

test("handlers never wait for the server, and failures show only in the status", async () => {
	configure({ token: TOKEN });
	let release;
	reply = (_req, res) => (release = () => res.writeHead(403).end(TOKEN));
	const session = load();
	session.emit("agent_start");
	session.emit("agent_end", end("error"));
	assert.equal(session.emit("agent_settled", { aborted: false }), undefined);
	await until(() => release);
	release();
	await sleep(50);
	assert.deepEqual(session.notes, []);
	await session.run("status");
	const { text } = session.notes[0];
	assert.match(text, /Last alert \(failed, .*\): failed, HTTP 403/);
	assert.ok(!text.includes(TOKEN) && !text.includes("topic-1"), text);
});

test("send reports timeouts, redirects and refused connections by code", async () => {
	const { config } = push.parseConfig({ server: base, topic: "t", token: TOKEN });
	const source = { host: "h", session: "s", project: "p" };
	reply = () => {};
	assert.equal(await push.send("test", source, config, 50), "no answer within 0.05 s");
	requests = [];
	reply = (_req, res) => res.writeHead(302, { location: "/other" }).end();
	assert.match(await push.send("test", source, config), /HTTP 302/);
	assert.equal(requests.length, 1);
	const closed = createServer();
	await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const { port } = closed.address();
	await new Promise((resolve) => closed.close(resolve));
	assert.equal(await push.send("test", source, { ...config, url: `http://127.0.0.1:${port}/` }), "network error (ECONNREFUSED)");
});

test("/push setup writes a private file with a fresh long topic and sends nothing", async () => {
	const session = load("tui", [(options) => options.find((o) => o.startsWith("My own")), `${base}/`]);
	await session.run("setup");
	const config = readBack();
	assert.deepEqual(Object.keys(config).sort(), ["server", "topic", "type"]);
	assert.equal(config.server, base);
	assert.match(config.topic, /^oppi-[a-z2-9]{26}$/);
	assert.notEqual(push.newTopic(), push.newTopic());
	if (process.platform !== "win32") assert.equal(statSync(file()).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(dir), ["oppi-push.json"]);
	assert.ok(session.notes.at(-1).text.includes(config.topic));
	await quiet();

	await session.run("test");
	await until(() => session.notes.at(-1).text === "Test alert sent.");
	assert.equal(requests[0].body.topic, config.topic);
});

test("/push setup for ntfy.sh, cancelled, and with a bad URL", async () => {
	await load("tui", [undefined]).run("setup");
	const bad = load("tui", ["My own ntfy server", "ftp://x"]);
	await bad.run("setup");
	assert.equal(bad.notes.at(-1).type, "error");
	assert.ok(!existsSync(file()));
	await load("tui", [(options) => options[0]]).run("setup");
	assert.equal(readBack().server, "https://ntfy.sh");
});

test("/push off keeps the topic, setup can turn it back on, and a token stays with its server", async () => {
	configure({ token: TOKEN, click: "https://me.example/" });
	await load().run("off");
	assert.deepEqual(readBack(), { server: base, topic: "topic-1", token: TOKEN, click: "https://me.example/", enabled: false });
	await load("tui", [(options) => options.find((o) => o.startsWith("Keep"))]).run("setup");
	assert.deepEqual(readBack(), { server: base, topic: "topic-1", token: TOKEN, click: "https://me.example/" });
	await load("tui", [(options) => options.find((o) => o.startsWith("ntfy.sh"))]).run("setup");
	const moved = readBack();
	assert.equal(moved.token, undefined);
	assert.notEqual(moved.topic, "topic-1");
	assert.equal(moved.click, "https://me.example/");
});

test("a file that does not parse is reported without quoting it, and left alone", async () => {
	writeFileSync(file(), `{"token": "${TOKEN}" oops`);
	const session = load("tui", [(options) => options[0]]);
	await session.run("");
	await session.run("setup");
	await session.run("off");
	for (const { text } of session.notes) assert.ok(!text.includes(TOKEN), text);
	assert.match(session.notes[0].text, /not valid JSON/);
	assert.match(readFileSync(file(), "utf8"), /oops$/);
});

test("a complete argument gets no suggestion, so Enter runs it", () => {
	const complete = load().commands.push.getArgumentCompletions;
	assert.deepEqual(complete("te").map((c) => c.value), ["test"]);
	assert.equal(complete("test"), null);
});

test("config validation", () => {
	const state = (data) => push.parseConfig(data).state;
	assert.equal(state({ topic: "t" }), "on");
	assert.equal(push.parseConfig({ topic: "t" }).config.waitMs, 30_000);
	assert.equal(push.parseConfig({ topic: "t" }).config.minRunMs, 60_000);
	for (const bad of [null, [], {}, { topic: "x".repeat(65) }, { topic: "t", type: "sms" }, { topic: "t", server: "https://u:p@h" }, { topic: "t", token: "a\nb" }, { type: "webhook", url: "file:///x" }])
		assert.equal(state(bad), "invalid", JSON.stringify(bad));
	const odd = push.parseConfig({ topic: "t", click: "javascript:1", waitSeconds: "5", server: "http://box.lan", token: "x" });
	assert.equal(odd.config.click, undefined);
	assert.equal(odd.config.waitMs, 30_000);
	assert.equal(odd.warnings.length, 3);
});

test("the status warns when others can read the config", { skip: process.platform === "win32" }, () => {
	configure();
	assert.deepEqual(push.loadConfig().warnings, []);
	chmodSync(file(), 0o644);
	assert.match(push.loadConfig().warnings[0], /chmod 600/);
});
