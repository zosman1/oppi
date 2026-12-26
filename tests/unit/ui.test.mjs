// node --test tests/unit/ui.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = /^(@earendil-works\/|typebox)/.test(specifier) && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});
const ui = await import("../../extension/ui.ts");

const plain = { fg: (_c, t) => t, bold: (t) => t };
const todo = (content, status = "pending") => ({ content, status });
const result = (todos, extra = {}) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details: { todos }, ...extra } });
const user = { type: "message", message: { role: "user", content: "next" } };
const assistant = (stopReason) => ({ type: "message", message: { role: "assistant", stopReason } });

function load() {
	const handlers = {};
	const tools = {};
	const commands = {};
	const sent = [];
	const known = []; // what pi.getCommands() lists
	const transformers = [];
	ui.default({
		getCommands: () => known,
		registerMarkdownTransformer: (transformer) => transformers.push(transformer),
		on: (name, handler) => (handlers[name] = handler),
		registerTool: (tool) => (tools[tool.name] = tool),
		registerCommand: (name, command) => (commands[name] = command),
		sendUserMessage: (text, options) => sent.push({ text, options }),
	});
	return { handlers, tools, commands, sent, known, transformers };
}

function context(mode, branch = []) {
	const widgets = new Map();
	const notes = [];
	return {
		widgets,
		notes,
		mode,
		cwd: "/nonexistent",
		isIdle: () => true,
		sessionManager: { getBranch: () => branch },
		ui: { theme: plain, setWidget: (key, value) => widgets.set(key, value), notify: (text) => notes.push(text) },
	};
}

test("the factory only subscribes", () => {
	const { tools, commands, handlers } = load();
	assert.deepEqual(Object.keys(tools), []);
	assert.deepEqual(Object.keys(commands), []);
	assert.ok(handlers.session_start);
});

test("nothing is registered or touched outside the TUI", () => {
	for (const mode of ["print", "json", "rpc"]) {
		const { handlers, tools, commands } = load();
		const ctx = context(mode, [result([todo("a")]), assistant("stop")]);
		handlers.session_start({}, ctx);
		handlers.session_tree({}, ctx);
		handlers.agent_start({}, ctx);
		handlers.message_start({ message: user.message }, ctx);
		handlers.agent_settled({ aborted: false }, ctx);
		assert.equal(handlers.resources_discover({}, ctx), undefined, "a --print task that starts with /commit is not a template");
		assert.deepEqual([Object.keys(tools), Object.keys(commands), ctx.widgets.size], [[], [], 0], mode);
	}
});

test("state follows the branch; failed calls are ignored", () => {
	const branch = [result([todo("old")]), result([todo("new")]), result([], { isError: true })];
	assert.deepEqual(ui.todosFromBranch(branch), [todo("new")]);
	assert.deepEqual(ui.todosFromBranch([]), []);
});

test("the tool replaces the list, drives the widget and clears it when all done", async () => {
	const { handlers, tools, commands } = load();
	const ctx = context("tui", [result([todo("restored")])]);
	handlers.session_start({}, ctx);
	const rendered = () => ctx.widgets.get("oppi-todos")?.({}, plain).render(40);
	assert.match(rendered().join("\n"), /restored/);

	const run = (todos) => tools.todo.execute("id", { todos }, undefined, undefined, ctx);
	const out = await run([todo("one", "completed"), todo("two\nlines\x1b[2J", "in_progress")]);
	assert.equal(out.content[0].text, "Todo list updated: 1/2 completed.");
	assert.equal(out.details.todos[1].content, "two lines [2J");
	assert.equal(rendered().length, 3);
	assert.doesNotMatch(rendered().join(""), /restored|\x1b\[2J/);

	await assert.rejects(run([todo("  ")]), /non-empty/);
	await run([todo("one", "completed")]);
	assert.equal(ctx.widgets.get("oppi-todos"), undefined);
	await commands.todos.handler("", ctx);
	assert.match(ctx.notes.at(-1), /Todos 1\/1\n✓ one/);

	handlers.session_tree({}, context("tui"));
	await commands.todos.handler("", ctx);
	assert.equal(ctx.notes.at(-1), "No todos.");
});

test("the widget stays within 10 lines and the width, keeping unfinished items", () => {
	const todos = Array.from({ length: 30 }, (_, i) => todo(`item ${i} ${"x".repeat(200)}`, i < 20 ? "completed" : "pending"));
	const lines = ui.widgetLines(todos, 30, plain);
	assert.equal(lines.length, 10);
	for (let i = 20; i < 28; i++) assert.ok(lines.some((l) => l.includes(`item ${i} `)), `item ${i}`);
	assert.match(lines.at(-1), /22 more/);
	// ASCII fixture: visible length equals string length once colour codes are removed
	for (const line of lines) assert.ok(line.replace(/\x1b\[[0-9;]*m/g, "").length <= 30, line);
});

test("the item in progress is always shown", () => {
	const todos = Array.from({ length: 12 }, (_, i) => todo(`item ${i}.`, i === 9 ? "in_progress" : "pending"));
	const lines = ui.widgetLines(todos, 80, plain);
	assert.equal(lines.length, 10);
	assert.ok(lines.some((l) => l.includes("▶ item 9.")), lines.join("\n"));
	assert.ok(lines.findIndex((l) => l.includes("item 6.")) < lines.findIndex((l) => l.includes("item 9.")), "list order");
	assert.match(lines.at(-1), /4 more/);
});

test("a new prompt after a finished answer hides the old list; steering and retries do not", async () => {
	const list = result([todo("one"), todo("two")]);
	const other = { type: "message", message: { role: "toolResult", toolName: "bash" } };
	const cases = [
		[[list], false],
		[[list, assistant("stop")], false], // what is left stays visible after the answer
		[[list, assistant("stop"), user], true],
		[[list, assistant("stop"), user, assistant("toolUse"), other], true],
		[[list, assistant("stop"), user, assistant("toolUse"), list], false], // the agent took it up again
		[[list, assistant("stop"), user, result([], { isError: true })], true],
		[[list, user], false], // steering
		[[list, assistant("toolUse"), other, user, assistant("stop")], false],
		[[list, assistant("aborted"), user], false],
		[[list, assistant("error"), user], false],
	];
	for (const [i, [branch, old]] of cases.entries()) assert.equal(ui.todosAreOld(branch), old, `case ${i}`);

	const { handlers, tools, commands } = load();
	const branch = [];
	const ctx = context("tui", branch);
	const shown = () => ctx.widgets.get("oppi-todos") !== undefined;
	handlers.session_start({}, ctx);
	const run = () => tools.todo.execute("id", { todos: [todo("one"), todo("two")] }, undefined, undefined, ctx);
	await run();
	branch.push(list);
	handlers.message_start({ message: user.message }, ctx);
	assert.ok(shown(), "steering keeps it");
	branch.push(user, assistant("stop"));
	handlers.message_start({ message: assistant("stop").message }, ctx);
	assert.ok(shown(), "only a prompt hides it");
	handlers.message_start({ message: user.message }, ctx);
	assert.ok(!shown());
	await commands.todos.handler("", ctx);
	assert.match(ctx.notes.at(-1), /Todos 0\/2/, "/todos still prints it");
	await run();
	assert.ok(shown(), "back once the agent updates it");

	const resumed = context("tui", [list, assistant("stop"), user, assistant("stop")]);
	handlers.session_tree({}, resumed);
	assert.equal(resumed.widgets.get("oppi-todos"), undefined);
});

test("tool rows are compact", () => {
	const { handlers, tools } = load();
	handlers.session_start({}, context("tui"));
	const todos = [todo("a", "completed"), todo("b", "in_progress")];
	const text = (component) => component.render(80).join("\n").trimEnd();
	assert.match(text(tools.todo.renderCall({ todos }, plain)), /^todo 2 items/);
	assert.match(text(tools.todo.renderCall({}, plain)), /^todo 0 items/);
	const out = { content: [], details: { todos } };
	assert.match(text(tools.todo.renderResult(out, { expanded: false }, plain)), /^1\/2 done {2}▶ b/);
	assert.equal(text(tools.todo.renderResult(out, { expanded: true }, plain)).split("\n").length, 2);
});

test("/init prompt respects Pi's context-file precedence", async () => {
	assert.match(ui.initPrompt([]), /write AGENTS\.md/);
	assert.match(ui.initPrompt(["CLAUDE.md"]), /carry its instructions/);
	assert.match(ui.initPrompt(["AGENTS.md"]), /improve the existing AGENTS\.md/);
	assert.match(ui.initPrompt(["AGENTS.MD"]), /improve the existing AGENTS\.MD/);
	assert.match(ui.initPrompt(["AGENTS.override.md"]), /loads it instead/);
	assert.match(ui.initPrompt([], "focus on tests"), /The user adds: focus on tests/);

	const { handlers, commands, sent } = load();
	const ctx = context("tui");
	handlers.session_start({}, ctx);
	await commands.init.handler("", ctx);
	assert.match(sent[0].text, /\/reload/);
	assert.match(ctx.notes[0], /\/reload/);
});

test("/init looks at the files that exist", async () => {
	const dir = mkdtempSync(join(tmpdir(), "oppi-init-"));
	try {
		for (const name of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(join(dir, name), "");
		const { handlers, commands, sent } = load();
		const ctx = { ...context("tui"), cwd: dir };
		handlers.session_start({}, ctx);
		await commands.init.handler("", ctx);
		assert.match(sent[0].text, /improve the existing AGENTS\.md/);
		assert.match(sent[0].text, /CLAUDE\.md exists/);
		assert.equal(sent[0].options, undefined);
		await commands.init.handler("", { ...ctx, isIdle: () => false });
		assert.deepEqual(sent[1].options, { deliverAs: "followUp" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const template = (name) => readFileSync(new URL(`../../prompts/${name}.md`, import.meta.url), "utf8");

test("/commit never pushes, /review never edits", () => {
	const commit = template("commit");
	assert.match(commit, /\bDo not push\./);
	assert.doesNotMatch(commit.replace("Do not push.", ""), /push/i);
	assert.match(commit, /never secrets/);
	assert.match(template("review"), /Do not edit files\./);
});

test("/commit and /review are offered in the TUI, unless the user has their own", () => {
	const { handlers, known } = load();
	const ctx = context("tui");
	handlers.session_start({}, ctx);
	const names = () => handlers.resources_discover({}, ctx).promptPaths.map((path) => path.match(/prompts\/(\w+)\.md$/)[1]);
	assert.deepEqual(names(), ["commit", "review"]);
	known.push({ name: "commit", source: "prompt" });
	assert.deepEqual(names(), ["review"]);
});

test("the transcript shows /commit and /review as typed", async () => {
	const { expandPromptTemplate } = await import(new URL("../../lock/node_modules/@earendil-works/pi-coding-agent/dist/core/prompt-templates.js", import.meta.url));
	const { parseFrontmatter } = await import(new URL("../../lock/node_modules/@earendil-works/pi-coding-agent/dist/utils/frontmatter.js", import.meta.url));
	const templates = ["commit", "review"].map((name) => ({ name, content: parseFrontmatter(template(name)).body }));
	const { transformers } = load(); // before session_start: /reload redraws the transcript that early
	const show = (text, messageType = "user") => transformers[0](text, { messageType, isStreaming: false, availableWidth: 80 });
	for (const typed of ["/commit", "/commit only the docs", "/review", "/review src/a.ts and $1"]) {
		const expanded = expandPromptTemplate(typed, templates);
		assert.notEqual(expanded, typed);
		assert.equal(show(expanded), typed);
		assert.equal(show(expanded, "assistant"), expanded);
	}
	for (const text of ["hello", "Review this. Do not edit files.", "Run git status"]) assert.equal(show(text), text);
});

test("the notification fires after a long run, once, and only in a terminal", () => {
	const { handlers } = load();
	const ctx = context("tui");
	handlers.session_start({}, ctx);
	const saved = { now: Date.now, write: process.stdout.write, tty: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), env: process.env };
	const run = ({ seconds, aborted = false, tty = true, again = false }) => {
		const written = [];
		let now = 1_000_000;
		Date.now = () => now;
		process.env = { PATH: saved.env.PATH }; // no display, no OPPI_NOTIFY
		Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
		process.stdout.write = (data) => written.push(data) > 0;
		try {
			handlers.agent_start({}, ctx);
			now += seconds * 1000;
			if (again) handlers.agent_start({}, ctx); // a retry or a queued follow-up
			handlers.agent_settled({ aborted }, ctx);
			handlers.agent_settled({ aborted }, ctx);
		} finally {
			Date.now = saved.now;
			process.stdout.write = saved.write;
			process.env = saved.env;
			if (saved.tty) Object.defineProperty(process.stdout, "isTTY", saved.tty);
			else delete process.stdout.isTTY;
		}
		return written;
	};
	assert.deepEqual(run({ seconds: 11 }), ["\x07"]);
	assert.deepEqual(run({ seconds: 11, again: true }), ["\x07"]);
	assert.deepEqual(run({ seconds: 9 }), []);
	assert.deepEqual(run({ seconds: 11, aborted: true }), []);
	assert.deepEqual(run({ seconds: 11, tty: false }), []);
});

test("notification conditions and terminal sequences", () => {
	assert.equal(ui.shouldNotify({}, false, 11_000), true);
	assert.equal(ui.shouldNotify({}, true, 11_000), false);
	assert.equal(ui.shouldNotify({}, false, 9_000), false);
	assert.equal(ui.shouldNotify({ OPPI_NOTIFY: "0" }, false, 11_000), false);
	assert.equal(ui.notification({}, "hi"), "\x07");
	assert.equal(ui.notification({ KITTY_WINDOW_ID: "1" }, "hi"), "\x1b]99;;hi\x1b\\\x07");
	assert.equal(ui.notification({ TERM_PROGRAM: "iTerm.app" }, "hi"), "\x1b]9;hi\x07\x07");
	assert.equal(ui.notification({ TERM_PROGRAM: "ghostty" }, "hi"), "\x1b]777;notify;oppi;hi\x07\x07");
	assert.equal(ui.notification({ LC_TERMINAL: "iTerm2", TMUX: "x" }, "hi"), "\x1bPtmux;\x1b\x1b]9;hi\x07\x1b\\\x07");
});

test("foot uses its own sequence", () => {
	for (const TERM of ["foot", "foot-extra"]) assert.equal(ui.notification({ TERM }, "hi"), "\x1b]777;notify;oppi;hi\x07\x07");
});

test("notify-send only for a local graphical session without a terminal sequence", () => {
	const call = (env) => {
		const written = [];
		const runs = [];
		ui.notify(env, "hi", (data) => written.push(data), (file, args) => runs.push([file, ...args]));
		return { written, runs };
	};
	for (const env of [{ DISPLAY: ":0" }, { WAYLAND_DISPLAY: "wayland-0", TMUX: "x", TERM: "tmux-256color" }]) {
		assert.deepEqual(call(env), { written: ["\x07"], runs: [["notify-send", "--app-name=oppi", "oppi", "hi"]] });
	}
	for (const env of [{}, { DISPLAY: ":0", SSH_CONNECTION: "a" }, { DISPLAY: ":0", SSH_TTY: "/dev/pts/1" }, { DISPLAY: ":0", TERM: "foot" }]) {
		assert.deepEqual(call(env).runs, [], JSON.stringify(env));
	}
});
