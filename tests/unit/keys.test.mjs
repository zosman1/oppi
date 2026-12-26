// node --test tests/unit/keys.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = specifier.startsWith("@earendil-works/") && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});
const keys = await import("../../extension/keys.ts");

const COMMANDS = [
	{ name: "help", source: "extension" },
	{ name: "clear", source: "extension" },
	{ name: "cost", source: "extension" },
	{ name: "rewind", source: "extension" },
	{ name: "add-dir", source: "extension" },
	{ name: "review", source: "prompt" },
	{ name: "skill:pdf", source: "skill" },
];
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A session with a stand-in for Pi's editor, driven through the registered handlers. */
function session({ mode = "tui", permissions = true, entries = [] } = {}) {
	const handlers = {};
	const commands = {};
	const listeners = {};
	const notes = [];
	const emitted = [];
	const submitted = [];
	let onInput;
	let widget;
	const state = { idle: true, escapes: 0, scrolled: 0, menu: undefined, custom: undefined, sessionNames: [], sessions: 0 };
	const editor = {
		actionHandlers: new Map(),
		history: [],
		text: "",
		getText: () => editor.text,
		setText: (text) => (editor.text = text),
		addToHistory: (text) => editor.history.unshift(text),
		onEscape: () => state.escapes++,
		onSubmit: (text) => submitted.push(text),
		isShowingAutocomplete: () => state.menu !== undefined,
		autocompleteList: { getSelectedItem: () => ({ value: state.menu }) },
		cancelAutocomplete: () => (state.menu = undefined),
	};
	state.focus = editor;
	const tui = { requestRender() {}, getFocusedComponent: () => state.focus, scrollToBottom: () => state.scrolled++ };
	class Theme {
		fg(color, text) {
			return `<${color}>${text}`;
		}
	}
	const theme = new Theme();
	const ctx = {
		mode,
		cwd: "/p",
		signal: undefined,
		isIdle: () => state.idle,
		abort: () => state.escapes++,
		shutdown: () => submitted.push("shutdown"),
		waitForIdle: async () => (state.idle = true),
		newSession: async ({ withSession }) => {
			state.sessions++;
			await withSession(ctx);
		},
		getContextUsage: () => undefined,
		sessionManager: { getEntries: () => entries, getSessionDir: () => "", getCwd: () => "/p" },
		ui: {
			theme,
			notify: (text, type) => notes.push(`${type}: ${text}`),
			getEditorText: () => editor.text,
			setEditorText: (text) => (editor.text = text),
			onTerminalInput: (handler) => {
				onInput = handler;
				return () => (onInput = undefined);
			},
			setWidget: (_key, factory) => (widget = factory(tui, { fg: (_c, t) => t })),
			custom: (factory) => new Promise((resolve) => (state.custom = factory(tui, { fg: (_c, t) => t }, {}, resolve))),
		},
	};
	const events = {
		on: (name, handler) => (listeners[name] ??= []).push(handler),
		emit: (name, data) => {
			emitted.push([name, data]);
			for (const handler of listeners[name] ?? []) handler(data);
		},
	};
	keys.default({
		events,
		on: (name, handler) => (handlers[name] = handler),
		registerCommand: (name, command) => (commands[name] = command),
		getCommands: () => COMMANDS,
		setSessionName: (name) => state.sessionNames.push(name),
	});
	handlers.session_start({}, ctx);
	if (permissions) events.emit("oppi:mode", { mode: "auto" });
	return {
		ctx, state, editor, handlers, commands, notes, emitted, submitted, events, theme,
		get listening() { return onInput !== undefined; },
		get widget() { return widget; },
		screen: () => widget.render(100).join("\n"),
		/** what reaches the editor; undefined when the key was taken */
		press: (data) => {
			const result = onInput(data);
			return result?.consume ? undefined : (result?.data ?? data);
		},
	};
}

const CTRL_C = ["\x03", "\x1b[99;5u", "\x1b[27;5;99~"];

test("nothing happens outside the TUI", () => {
	for (const mode of ["print", "json", "rpc"]) {
		const s = session({ mode });
		assert.deepEqual(Object.keys(s.commands), []);
		assert.equal(s.listening, false);
		assert.equal(s.widget, undefined);
		assert.equal(s.handlers.input({ text: "/typo", source: "interactive" }, s.ctx), undefined);
		assert.equal(s.handlers.message_end({ message: { role: "assistant", stopReason: "error", content: [] } }, { ...s.ctx, signal: { aborted: true } }), undefined);
		assert.equal(s.theme.fg("error", "Operation aborted"), "<error>Operation aborted");
	}
});

test("unknown commands are caught; paths, templates, skills and text are not", () => {
	const exists = (path) => path === "/tmp" || path === "/etc";
	const problem = (text) => keys.commandProblem(text, COMMANDS, exists);
	for (const text of ["hello", "/etc/hosts", "/etc/hosts is odd", "/tmp", "/tmp is full", "/review", "/review this", "/review\nthis", "/skill:pdf x", "// comment", "/usr/bin/foo: not found", "/a.txt", "a /typo"]) {
		assert.equal(problem(text), undefined, text);
	}
	assert.equal(problem("/hepl"), "Unknown command: /hepl. Did you mean /help?");
	assert.equal(problem("/hepl me"), "Unknown command: /hepl. Did you mean /help?");
	assert.match(problem("/typo\nmore"), /^Unknown command: \/typo\./);
	assert.equal(problem("/zzzzzz"), "Unknown command: /zzzzzz. /help lists the commands.");
	assert.match(problem("/skill:nope"), /^Unknown command/);
	assert.match(problem("/"), /Type a command/);
	// known, but Pi would have sent these to the model
	assert.match(problem("/clear\nplease"), /same line/);
	assert.match(problem("/settings now"), /takes no arguments/);
	assert.match(problem("/compact"), /press Enter/);
});

test("the closest command, by typo, prefix or Claude Code name", () => {
	const names = ["help", "clear", "cost", "rewind", "resume", "review", "skill:pdf", "permissions", "name"];
	const near = (typed) => keys.closest(typed, names);
	assert.equal(near("claer"), "clear");
	assert.equal(near("Clear"), "clear");
	assert.equal(near("perm"), "permissions");
	assert.equal(near("usage"), "cost");
	assert.equal(near("undo"), "rewind");
	assert.equal(near("pdf"), "skill:pdf");
	assert.equal(near("deploy"), undefined);
	assert.equal(keys.closest("undo", ["help"]), undefined);
	assert.equal(keys.distance("ab", "ba"), 1);
	assert.equal(keys.distance("", "abc"), 3);
});

test("input: only what the user typed is checked, the text comes back, the view follows", () => {
	const s = session();
	const send = (text, source = "interactive") => s.handlers.input({ text, source }, s.ctx);
	assert.equal(send("hello"), undefined);
	assert.equal(s.state.scrolled, 1);
	assert.equal(send("/typo", "extension"), undefined);
	assert.equal(s.state.scrolled, 1);
	assert.deepEqual(send("/typo it"), { action: "handled" });
	assert.equal(s.editor.text, "/typo it");
	assert.match(s.notes[0], /^warning: Unknown command: \/typo/);
	// something typed in the meantime is not overwritten
	s.editor.text = "next";
	send("/other");
	assert.equal(s.editor.text, "next");
});

test("Ctrl+C clears the draft, then exits; both encodings", () => {
	for (const ctrlC of CTRL_C) {
		const s = session();
		s.editor.text = "draft";
		assert.equal(s.press(ctrlC), undefined);
		assert.equal(s.editor.text, "");
		assert.deepEqual(s.editor.history, ["draft"]);
		assert.match(s.screen(), /Press Ctrl\+C again to exit/);
		assert.deepEqual(s.submitted, []);
		s.press(ctrlC);
		assert.deepEqual(s.submitted, ["/quit"]);
	}
});

test("Ctrl+C: text typed in between is cleared, not lost to an exit; the window is 2s", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1e12 });
	const s = session();
	s.press("\x03");
	s.editor.text = "typed quickly";
	s.press("\x03");
	assert.deepEqual(s.submitted, []);
	assert.deepEqual(s.editor.history, ["typed quickly"]);
	t.mock.timers.tick(2001);
	assert.equal(s.screen(), "");
	s.press("\x03");
	assert.deepEqual(s.submitted, []);
	t.mock.timers.tick(1900);
	s.press("\x03");
	assert.deepEqual(s.submitted, ["/quit"]);
});

test("Ctrl+C interrupts running work and keeps the draft", () => {
	const s = session();
	s.press("\x03"); // armed while idle, then a prompt starts
	s.state.idle = false;
	s.editor.text = "draft";
	s.press("\x03");
	assert.equal(s.state.escapes, 1);
	assert.equal(s.editor.text, "draft");
	assert.deepEqual(s.submitted, []);
	// a tool that will not stop does not trap the user
	s.press("\x03");
	assert.match(s.screen(), /Still stopping/);
	assert.deepEqual(s.submitted, []);
	s.press("\x03");
	assert.deepEqual(s.submitted, ["/quit"]);
});

test("a held or released key is not a second press", () => {
	const s = session();
	s.press("\x1b[99;5u");
	assert.equal(s.press("\x1b[99;5:2u"), undefined);
	assert.equal(s.press("\x1b[99;5:3u"), "\x1b[99;5:3u");
	assert.deepEqual(s.submitted, []);
	s.press("\x1b[27u");
	s.press("\x1b[27;1:2u");
	s.press("\x1b[27;1:3u");
	assert.ok(!s.emitted.some(([name]) => name === "oppi:open-rewind"));
});

test("Ctrl+C and Esc stop a ! command", () => {
	const entries = [];
	const s = session({ entries });
	s.handlers.user_bash({}, s.ctx);
	s.press("\x03");
	assert.equal(s.state.escapes, 1);
	s.handlers.user_bash({}, s.ctx);
	assert.equal(s.press("\x1b"), "\x1b");
	s.handlers.user_bash({}, s.ctx);
	entries.push({ type: "message", message: { role: "bashExecution" } }); // it finished
	s.press("\x03");
	assert.equal(s.state.escapes, 1);
	assert.match(s.screen(), /again to exit/);
});

test("Esc Esc opens rewind when empty, clears a draft otherwise", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1e12 });
	const opened = (s) => s.emitted.filter(([name]) => name === "oppi:open-rewind").length;
	for (const presses of [["\x1b", "\x1b"], ["\x1b[27u", "\x1b[27u"], ["\x1b\x1b"]]) {
		const s = session();
		for (const data of presses) assert.equal(s.press(data), undefined);
		assert.equal(opened(s), 1);
		assert.equal(s.emitted.at(-1)[1].ctx, s.ctx);
		s.editor.text = "draft";
		for (const data of presses) assert.equal(s.press(data), undefined);
		assert.equal(opened(s), 1);
		assert.equal(s.editor.text, "");
		assert.deepEqual(s.editor.history, ["draft"]);
	}
	const s = session();
	s.press("\x1b");
	t.mock.timers.tick(900);
	s.press("\x1b");
	assert.equal(opened(s), 0);
	assert.equal(s.press("x"), "x");
	s.press("\x1b");
	assert.equal(opened(s), 0);
});

test("one Esc still reaches Pi while it works, in menus and in shell mode", () => {
	const s = session();
	s.state.idle = false;
	assert.equal(s.press("\x1b"), "\x1b");
	assert.equal(s.press("\x1b[27u"), "\x1b[27u");
	assert.equal(s.press("\x1b\x1b"), "\x1b"); // two quick presses, which Pi would ignore
	s.state.idle = true;
	s.state.menu = "help";
	assert.equal(s.press("\x1b"), "\x1b");
	s.state.menu = undefined;
	s.editor.text = "!";
	assert.equal(s.press("\x1b"), "\x1b");
});

test("Shift+Tab follows the mode and never picks bypass", () => {
	const s = session();
	const asked = [];
	s.events.on("oppi:set-mode", ({ mode, done }) => {
		asked.push(mode);
		if (mode === "plan") return done(false, "busy");
		done(true);
		s.events.emit("oppi:mode", { mode });
	});
	for (const data of ["\x1b[Z", "\x1b[9;2u", "\x1b[Z"]) assert.equal(s.press(data), undefined);
	assert.deepEqual(asked, ["default", "accept-edits", "plan"]);
	assert.deepEqual(s.notes, ["warning: Could not switch to plan: busy"]);
	s.events.emit("oppi:mode", { mode: "bypass" });
	s.press("\x1b[Z");
	assert.equal(asked.at(-1), "auto");
	assert.equal(keys.nextMode("plan"), "auto");
	// nobody announced a mode: the key keeps Pi's meaning
	const plain = session({ permissions: false });
	assert.equal(plain.press("\x1b[Z"), "\x1b[Z");
	assert.ok(!keys.shortcutLines(120, false).join("").includes("Shift+Tab"));
});

test("? toggles the shortcuts on an empty prompt only", () => {
	const s = session();
	for (const data of ["?", "\x1b[63;2u", "\x1b[47:63;2u", "\x1b[27;2;63~"]) {
		assert.equal(s.press(data), undefined);
		assert.match(s.screen(), /Shift\+Tab/);
		assert.equal(s.press(data), undefined);
		assert.equal(s.screen(), "");
	}
	s.press("?");
	assert.equal(s.press("a"), "a");
	assert.equal(s.screen(), "");
	s.press("?");
	assert.equal(s.press("\x1b"), undefined);
	assert.equal(s.screen(), "");
	s.editor.text = "why";
	assert.equal(s.press("?"), "?");
	for (const width of [20, 60, 100, 200]) for (const line of keys.shortcutLines(width, true)) assert.ok(line.length <= width + 8, line);
});

test("dialogs, pastes, mouse and terminal reports are left alone", () => {
	const s = session();
	for (const data of ["\x1b[200~?\x1b[201~", `\x1b[200~${"x".repeat(100)}\x1b[201~`, "\x1b[<0;10;10M", "\x1b[I", "\x1b[O", "hello", "\r", "\x1b[A", "é"]) assert.equal(s.press(data), data);
	s.state.focus = { handleInput() {}, getText: () => "" };
	for (const data of [...CTRL_C, "\x1b", "\x1b\x1b", "\x1b[Z", "?", "\x12"]) assert.equal(s.press(data), data);
	s.state.focus = null;
	assert.equal(s.press("\x03"), "\x03");
	assert.deepEqual(s.submitted, []);
	// a session that is gone must not swallow keys
	s.state.focus = s.editor;
	s.ctx.isIdle = () => {
		throw new Error("stale");
	};
	assert.equal(s.press("\x03"), "\x03");
});

test("Enter does not run a menu entry the typed word does not begin", () => {
	const enter = (typed, entry, before = []) => {
		const s = session();
		s.editor.text = typed;
		s.state.menu = entry;
		for (const data of before) s.press(data);
		assert.equal(s.press("\r"), "\r");
		return s.state.menu === entry; // still open: Pi will take the entry
	};
	assert.equal(enter("/cl", "clear"), true);
	assert.equal(enter("/dir", "add-dir"), true);
	assert.equal(enter("/adddir", "add-dir"), true);
	assert.equal(enter("/pdf", "skill:pdf"), true);
	assert.equal(enter("/ext", "exit"), false);
	assert.equal(enter("/ext", "exit", ["\x1b[B"]), true); // picked with the arrows
	assert.equal(enter("/permissions x", "auto"), true);
});

test("Ctrl+R puts the chosen prompt in the editor without sending it", async () => {
	const s = session();
	s.editor.history = ["third", "second one", "first\nof two", "second one"];
	s.editor.text = "draft";
	assert.equal(s.press("\x12"), undefined);
	await tick();
	const search = s.state.custom;
	assert.match(search.render(60).join("\n"), /› third/);
	for (const c of "one sec") search.handleInput(c);
	const lines = search.render(60);
	assert.ok(lines.some((line) => line.includes("› second one")));
	assert.ok(!lines.some((line) => line.includes("third")));
	search.handleInput("\r");
	await tick();
	assert.equal(s.editor.text, "second one");
	assert.equal(s.editor.history[0], "draft");
	assert.deepEqual(s.submitted, []);
	for (const cancel of ["\x1b", "\x03", "\x1b[27u"]) {
		s.press("\x1b[114;5u");
		await tick();
		s.state.custom.handleInput(cancel);
		await tick();
		assert.equal(s.editor.text, "second one");
	}
});

test("the picker moves, merges older prompts and fits the width", () => {
	const prompts = Array.from({ length: 20 }, (_, i) => `prompt ${i} ${"長い".repeat(40)}\x1b[31m`);
	let chosen;
	const search = new keys.PromptSearch(prompts, { fg: (_c, t) => t }, (value) => (chosen = value));
	for (let i = 0; i < 10; i++) search.handleInput("\x12");
	search.handleInput("\x1b[A");
	search.add(["older", prompts[0]]);
	for (const width of [10, 40, 120]) assert.ok(!search.render(width).join("").includes("\x1b[31m"));
	search.handleInput("\t");
	assert.equal(chosen, prompts[9]);
	for (const c of "older") search.handleInput(c);
	search.handleInput("\r");
	assert.equal(chosen, "older");
	for (const c of "zzz") search.handleInput(c);
	assert.match(search.render(60).join("\n"), /No match/);
	search.handleInput("\r");
	assert.equal(chosen, undefined);
});

test("prompts of past sessions, newest first, this project only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "keys-"));
	try {
		const file = (name, cwd, messages, time) => {
			writeFileSync(join(dir, name), [JSON.stringify({ type: "session", cwd }), ...messages.map((message) => JSON.stringify({ type: "message", message })), '{"role":"user", cut'].join("\n"));
			utimesSync(join(dir, name), time, time);
		};
		const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
		file("a.jsonl", "/p", [user("old 1"), { role: "assistant", content: [{ type: "text", text: "reply" }] }, user("old 2"), user("both")], 100);
		file("b.jsonl", "/p", [user("both"), { role: "bashExecution", command: "ls" }, user('<skill name="x">body</skill>'), { role: "user", content: "new" }], 200);
		file("c.jsonl", "/elsewhere", [user("other project")], 300);
		assert.deepEqual(await keys.pastPrompts(dir, "/p"), ["new", "!ls", "both", "old 2", "old 1"]);
		assert.deepEqual(await keys.pastPrompts(dir, "/p", { files: 50, bytes: 1e6, prompts: 2 }), ["new", "!ls"]);
		assert.deepEqual(await keys.pastPrompts(join(dir, "missing"), "/p"), []);
		assert.deepEqual(await keys.pastPrompts("", "/p"), []);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("interruptions are drawn calmly, real errors stay red", () => {
	const { theme } = session();
	assert.equal(theme.fg("error", "Operation aborted"), "<muted>Interrupted");
	assert.equal(theme.fg("error", "Error: Operation aborted"), "<muted>Interrupted");
	assert.equal(theme.fg("error", "Aborted after 2 retry attempts"), "<muted>Interrupted while retrying");
	assert.equal(theme.fg("error", "Error: Retry failed after 1 attempts: Retry cancelled"), "<muted>Interrupted while retrying");
	for (const text of ["Error: 503 overloaded", "Error: Retry failed after 3 attempts: 503", "Error: This operation was aborted"]) assert.equal(theme.fg("error", text), `<error>${text}`);
	assert.equal(theme.fg("text", "Operation aborted"), "<text>Operation aborted");
	const once = theme.fg;
	keys.calmInterruptions(theme);
	assert.equal(theme.fg, once);
});

test("the message keeps its stop reason, and is only touched when the user stopped and no retry depends on it", () => {
	const s = session();
	const end = (message, aborted) => s.handlers.message_end({ message }, { ...s.ctx, signal: { aborted } });
	const message = { role: "assistant", stopReason: "error", content: [], errorMessage: "This operation was aborted" };
	assert.deepEqual(end(message, true), { message: { ...message, errorMessage: "Operation aborted" } });
	assert.equal(end(message, false), undefined);
	assert.equal(end({ ...message, errorMessage: "503 overloaded" }, true), undefined); // retryable
	assert.equal(end({ ...message, stopReason: "aborted" }, true), undefined);
	assert.equal(end({ role: "user", content: [] }, true), undefined);
});

test("/clear, /exit, /cost and /config", async () => {
	const s = session({ entries: [{ type: "message", message: { role: "user" } }] });
	s.state.idle = false;
	await s.commands.clear.handler(" old work ", s.ctx);
	assert.match(s.notes[0], /when this turn is over/);
	assert.equal(s.state.sessions, 1);
	assert.deepEqual(s.state.sessionNames, ["old work"]);
	assert.match(s.notes[1], /New conversation\. \/resume/);
	await s.commands.exit.handler("", s.ctx);
	await s.commands.config.handler("", s.ctx);
	assert.deepEqual(s.submitted, ["/quit", "/settings"]);
	await s.commands.cost.handler("", s.ctx);
	assert.match(s.notes.at(-1), /Session cost: \$0/);
});

test("cost counts every kind of entry", () => {
	const usage = (cost) => ({ input: 1000, output: 10, cacheRead: 2_000_000, cacheWrite: 0, cost: { total: cost } });
	const entries = [{ type: "message", message: { role: "assistant", usage: usage(0.5) } }, { type: "compaction", usage: usage(0.25) }, { type: "message", message: { role: "user" } }, { type: "custom" }];
	assert.equal(keys.costText(entries, { tokens: 1500, contextWindow: 200_000, percent: 0.75 }), "Session cost: $0.75\nTokens: 2.0k in · 20 out · 4.00M cache read · 0 cache write\nContext: 1.5k of 200.0k (1%)");
	assert.match(keys.costText([{ type: "message", message: { usage: usage(0) } }]), /unknown \(no prices/);
	assert.match(keys.costText([{ type: "message", message: { usage: usage(0.0123) } }]), /\$0\.0123/);
});
