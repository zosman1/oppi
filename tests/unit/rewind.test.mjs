// node --test tests/unit/rewind.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	chownSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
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
const { default: rewind, loadEvents, plan, prune, recordAfter, restore, snapshot } = await import("../../extension/rewind.ts");

const limits = { maxFile: 1000, maxTotal: 10_000 };

const leftovers = [];
process.on("exit", () => {
	for (const dir of leftovers) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const root = mkdtempSync(join(tmpdir(), "rewind-"));
	leftovers.push(root);
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	const dir = join(root, "store", "s1");
	let n = 0;
	const file = (name) => join(cwd, name);
	/** what an agent edit/write does: snapshot, change, record */
	const agent = (name, content, entry = "p1", l = limits) => {
		const id = `c${++n}`;
		const e = snapshot(dir, { id, path: name, cwd, entry, ts: n }, l);
		mkdirSync(join(e.path, ".."), { recursive: true });
		writeFileSync(e.path, content);
		recordAfter(dir, id, e.path, l);
		return e;
	};
	const planFrom = (ts = 0, l = limits) => plan(loadEvents(dir), (e) => e.ts >= ts, l);
	return { root, cwd, dir, file, agent, planFrom };
}
const text = (p) => readFileSync(p, "utf8");

test("restores content and mode, deletes created files and their new directories", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	chmodSync(s.file("a"), 0o755);
	s.agent("a", "two");
	s.agent("a", "three", "p2");
	s.agent("new/deep/b", "hi", "p2");
	const items = s.planFrom(0);
	assert.deepEqual(items.map((i) => [i.external, i.blocked]), [[false, undefined], [false, undefined]]);
	assert.equal(restore(s.dir, items, "p1", limits).done.length, 2);
	assert.equal(text(s.file("a")), "one");
	assert.equal(statSync(s.file("a")).mode & 0o777, 0o755);
	assert.equal(existsSync(s.file("new")), false);
});

test("a later prompt restores only to its own starting point", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	s.agent("a", "two");
	s.agent("a", "three", "p2");
	restore(s.dir, s.planFrom(2), "p2", limits);
	assert.equal(text(s.file("a")), "two");
});

test("flags changes made outside edit/write, after and between agent writes", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	writeFileSync(s.file("b"), "one");
	s.agent("a", "two");
	s.agent("b", "two");
	writeFileSync(s.file("a"), "user");
	writeFileSync(s.file("b"), "user");
	s.agent("b", "three"); // builds on the user's change
	const items = s.planFrom(0);
	assert.deepEqual(items.map((i) => i.external), [true, true]);
});

test("overlapping calls on one file are not reported as outside changes", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	snapshot(s.dir, { id: "x", path: "a", cwd: s.cwd, entry: "p", ts: 1 }, limits);
	snapshot(s.dir, { id: "y", path: "a", cwd: s.cwd, entry: "p", ts: 2 }, limits);
	writeFileSync(s.file("a"), "two");
	recordAfter(s.dir, "x", s.file("a"), limits);
	writeFileSync(s.file("a"), "three");
	recordAfter(s.dir, "y", s.file("a"), limits);
	assert.equal(s.planFrom(0)[0].external, false);
});

test("a call with no recorded result is treated as unexplained once the file differs", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	snapshot(s.dir, { id: "x", path: "a", cwd: s.cwd, entry: "p", ts: 1 }, limits);
	assert.equal(s.planFrom(0).length, 0);
	writeFileSync(s.file("a"), "two");
	assert.equal(s.planFrom(0)[0].external, true);
});

test("backs up before restoring, so a restore can be undone", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	s.agent("a", "two");
	s.agent("b", "made");
	writeFileSync(s.file("a"), "user work");
	const { batch } = restore(s.dir, s.planFrom(0), "p1", limits);
	assert.equal(text(s.file("a")), "one");
	restore(s.dir, plan(loadEvents(s.dir), (e) => e.batch === batch, limits), null, limits);
	assert.equal(text(s.file("a")), "user work");
	assert.equal(text(s.file("b")), "made");
});

test("does not overwrite a file that changed after the plan was made", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	s.agent("a", "two");
	const items = s.planFrom(0);
	writeFileSync(s.file("a"), "newer");
	const result = restore(s.dir, items, "p1", limits);
	assert.equal(result.done.length, 0);
	assert.equal(text(s.file("a")), "newer");
});

test("skips huge files and a full store, and says why", () => {
	const s = setup();
	writeFileSync(s.file("big"), "x".repeat(2000));
	const e = s.agent("big", "small");
	assert.match(e.state.why, /too large/);
	assert.match(s.planFrom(0)[0].blocked, /too large/);
	writeFileSync(s.file("c"), "y".repeat(900));
	assert.match(s.agent("c", "z", "p1", { maxFile: 1000, maxTotal: 100 }).state.why, /store full/);
});

test("never follows a symlink out of the project", () => {
	const s = setup();
	const outside = join(s.root, "outside");
	writeFileSync(outside, "secret");
	symlinkSync(outside, s.file("link"));
	const e = snapshot(s.dir, { id: "1", path: "link", cwd: s.cwd, entry: "p", ts: 1 }, limits);
	assert.match(e.state.why, /outside/);
	assert.equal(readdirSync(join(s.dir, "blobs")).length, 0);

	// a tracked file later replaced by a symlink
	writeFileSync(s.file("a"), "one");
	s.agent("a", "two");
	rmSync(s.file("a"));
	symlinkSync(outside, s.file("a"));
	const item = s.planFrom(0).find((i) => i.path === s.file("a"));
	assert.match(item.blocked, /symlink/);
	restore(s.dir, [item], "p", limits);
	assert.equal(text(outside), "secret");
});

test("a parent directory swapped for a symlink is not written through", () => {
	const s = setup();
	mkdirSync(s.file("d"));
	writeFileSync(s.file("d/a"), "one");
	s.agent("d/a", "two");
	rmSync(s.file("d"), { recursive: true });
	mkdirSync(join(s.root, "elsewhere"));
	symlinkSync(join(s.root, "elsewhere"), s.file("d"));
	restore(s.dir, s.planFrom(0), "p", limits);
	assert.equal(existsSync(join(s.root, "elsewhere", "a")), false);
});

test("store permissions, torn log lines, pruning", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	s.agent("a", "two");
	assert.equal(statSync(s.dir).mode & 0o777, 0o700);
	assert.equal(statSync(join(s.dir, "log.jsonl")).mode & 0o777, 0o600);
	const [blob] = readdirSync(join(s.dir, "blobs"));
	assert.equal(statSync(join(s.dir, "blobs", blob)).mode & 0o777, 0o600);
	writeFileSync(join(s.dir, "log.jsonl"), `${text(join(s.dir, "log.jsonl"))}{"t":"bef`);
	s.agent("a", "three");
	assert.equal(loadEvents(s.dir).length, 4);
	const old = new Date(Date.now() - 40 * 86400_000);
	utimesSync(join(s.dir, "log.jsonl"), old, old);
	const store = join(s.root, "store");
	mkdirSync(join(store, "unrelated"));
	prune(store, "s1");
	assert.equal(existsSync(s.dir), true);
	prune(store, "other"); // only marks it
	assert.equal(existsSync(s.dir), true);
	prune(store, "other", Date.now() + 8 * 86400_000);
	assert.deepEqual(readdirSync(store), ["unrelated"]);
});

test("outside the TUI nothing is registered or written", () => {
	const s = setup();
	process.env.OPPI_REWIND_DIR = join(s.root, "never");
	const handlers = {};
	const calls = [];
	rewind({ on: (n, f) => (handlers[n] = f), registerCommand: (n) => calls.push(n), registerTool: () => calls.push("tool") });
	for (const mode of ["print", "json", "rpc"]) {
		handlers.session_start({}, { mode });
		handlers.tool_call({ toolName: "write", toolCallId: "1", input: { path: "a" } }, { mode, cwd: s.cwd });
		handlers.tool_result({ toolCallId: "1" });
		handlers.agent_end({});
	}
	assert.deepEqual(calls, []);
	assert.equal(existsSync(join(s.root, "never")), false);
	delete process.env.OPPI_REWIND_DIR;
});

test("a call that changed nothing never leads to reverting the user's later edit", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	snapshot(s.dir, { id: "x", path: "a", cwd: s.cwd, entry: "p", ts: 1 }, limits);
	recordAfter(s.dir, "x", s.file("a"), limits); // failed edit
	writeFileSync(s.file("a"), "user");
	assert.deepEqual(s.planFrom(0), []);
});

test("a call that never finished does not hide later outside changes", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	snapshot(s.dir, { id: "dead", path: "a", cwd: s.cwd, entry: "p1", ts: 1 }, limits);
	writeFileSync(s.file("a"), "two");
	s.agent("a", "three", "p2");
	writeFileSync(s.file("a"), "user");
	s.agent("a", "four", "p3");
	assert.equal(s.planFrom(0)[0].external, true);
});

test("keeps the user's mode and hard links", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	writeFileSync(s.file("h"), "one");
	linkSync(s.file("h"), s.file("h2"));
	s.agent("a", "two");
	s.agent("h", "two");
	chmodSync(s.file("a"), 0o755);
	restore(s.dir, s.planFrom(0), "p", limits);
	assert.equal(statSync(s.file("a")).mode & 0o777, 0o755);
	assert.equal(text(s.file("h2")), "one");
});

test("an unreadable path is not mistaken for a missing one", { skip: process.getuid?.() === 0 }, () => {
	const s = setup();
	mkdirSync(s.file("d"));
	writeFileSync(s.file("d/a"), "one");
	chmodSync(s.file("d"), 0);
	const e = snapshot(s.dir, { id: "1", path: "d/a", cwd: s.cwd, entry: "p", ts: 1 }, limits);
	chmodSync(s.file("d"), 0o700);
	assert.equal(e.state.k, "other");
});

test("symlink loops and dangling links out of the project are refused", () => {
	const s = setup();
	symlinkSync(s.file("loop"), s.file("loop"));
	symlinkSync(join(s.root, "nowhere"), s.file("dangling"));
	for (const [i, path] of ["loop", "dangling"].entries()) {
		assert.equal(snapshot(s.dir, { id: `${i}`, path, cwd: s.cwd, entry: "p", ts: i }, limits).state.k, "other");
	}
});

test("pruning leaves directories that hold anything of someone else's", () => {
	const s = setup();
	writeFileSync(s.file("a"), "one");
	s.agent("a", "two");
	writeFileSync(join(s.dir, "notes.txt"), "mine");
	prune(join(s.root, "store"), "other", Date.now() + 40 * 86400_000);
	assert.equal(existsSync(join(s.dir, "notes.txt")), true);
});

test("/rewind: confirm before restoring, cancel changes nothing, restore both, then undo", async () => {
	const s = setup();
	process.env.OPPI_REWIND_DIR = join(s.root, "ui-store");
	try {
		const handlers = {};
		let command;
		rewind({ on: (n, f) => (handlers[n] = f), registerCommand: (_n, c) => (command = c.handler) });
		const entry = { id: "u1", type: "message", timestamp: new Date(Date.now() - 1000).toISOString(), message: { role: "user", content: "change a" } };
		const picks = [];
		const seen = [];
		const notes = [];
		const navigated = [];
		const ctx = {
			mode: "tui",
			cwd: s.cwd,
			isIdle: () => true,
			navigateTree: async (id) => (navigated.push(id), { cancelled: false }),
			sessionManager: { getSessionId: () => "sid", getEntries: () => [entry], getBranch: () => [entry], getHeader: () => ({}) },
			ui: {
				notify: (m) => notes.push(m),
				select: async (title, options) => {
					seen.push(title);
					return options.find((o) => o.includes(picks.shift()));
				},
			},
		};
		handlers.session_start({}, ctx);
		writeFileSync(s.file("a"), "one");
		handlers.tool_call({ toolName: "write", toolCallId: "1", input: { path: "a" } }, ctx);
		writeFileSync(s.file("a"), "two");
		handlers.tool_result({ toolCallId: "1" });

		picks.push("change a", "code and conversation", "Cancel");
		await command("", ctx);
		assert.equal(text(s.file("a")), "two");
		assert.deepEqual(navigated, []);
		assert.match(seen.at(-1), /revert +a[\s\S]*bash/);

		picks.push("change a", "code and conversation", "Restore 1 file");
		await command("", ctx);
		assert.equal(text(s.file("a")), "one");
		assert.deepEqual(navigated, ["u1"]);
		assert.match(notes.at(-1), /Restored 1 file/);

		picks.push("Undo", "Restore 1 file");
		await command("", ctx);
		assert.equal(text(s.file("a")), "two");
	} finally {
		delete process.env.OPPI_REWIND_DIR;
	}
});

// ---------------------------------------------------------------------------------------------
// Whole command, with scripted menus
// ---------------------------------------------------------------------------------------------

const DAY = 86400_000;
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
let calls = 0;

/** A project, a store, and oppi sessions on them. */
function world(t, storeDir, base = tmpdir()) {
	const root = mkdtempSync(join(base, "rewind-w-"));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	process.env.OPPI_REWIND_DIR = storeDir ?? join(root, "store");
	const clock = { offset: 0 };
	const now = Date.now;
	Date.now = () => now() + clock.offset;
	t.after(() => {
		Date.now = now;
		delete process.env.OPPI_REWIND_DIR;
		delete process.env.OPPI_REWIND_MAX_FILE_BYTES;
		rmSync(root, { recursive: true, force: true });
	});
	const w = { root, cwd, clock, store: process.env.OPPI_REWIND_DIR, file: (n) => join(cwd, n), get: (n) => read(join(cwd, n)) };

	/** Start oppi on a session. `reason` and `parent` as Pi reports them. */
	w.open = (sid, { entries = [], leaf = entries.at(-1)?.id ?? null, reason = "startup", parent } = {}) => {
		const handlers = {};
		const bus = {};
		const s = { sid, entries, leaf, notes: [], titles: [], menus: [], sent: [], idle: true };
		let command;
		let answer = () => undefined;
		const pi = {
			on: (n, f) => (handlers[n] = f),
			registerCommand: (_n, c) => (command = c.handler),
			events: { on: (n, f) => ((bus[n] = f), () => delete bus[n]) },
			getCommands: () => [{ name: "rewind", source: "extension" }],
			sendUserMessage: (text, options) => {
				s.sent.push([text, options]);
				s.running = command("", ctx);
			},
		};
		rewind(pi);
		s.file = join(root, `${sid}.jsonl`);
		writeFileSync(s.file, `${JSON.stringify({ type: "session", id: sid, parentSession: parent })}\n`);
		const branch = () => {
			const out = [];
			for (let id = s.leaf; id; id = out[0].parentId) out.unshift(s.entries.find((e) => e.id === id));
			return out;
		};
		const ctx = {
			mode: "tui",
			cwd,
			isIdle: () => s.idle,
			navigateTree: async (id) => ((s.leaf = s.entries.find((e) => e.id === id).parentId), { cancelled: false }),
			sessionManager: { getSessionId: () => sid, getEntries: () => s.entries, getBranch: branch, getHeader: () => ({ parentSession: parent }) },
			ui: {
				notify: (m) => s.notes.push(m),
				select: async (title, options) => {
					s.titles.push(title);
					s.menus.push(options);
					return answer(options, title);
				},
			},
		};
		Object.assign(s, { ctx, handlers, bus, branch, parent });
		s.prompt = (id) => {
			s.entries.push({ id, parentId: s.leaf, type: "message", timestamp: new Date(Date.now()).toISOString(), message: { role: "user", content: id } });
			s.leaf = id;
			return s;
		};
		s.call = (name, act) => {
			const id = `c${++calls}`;
			handlers.tool_call({ toolName: "write", toolCallId: id, input: { path: name } }, ctx);
			act?.();
			handlers.tool_result({ toolCallId: id });
		};
		s.write = (name, content) =>
			s.call(name, () => {
				mkdirSync(join(w.file(name), ".."), { recursive: true });
				writeFileSync(w.file(name), content);
			});
		const run = async (f) => {
			answer = f;
			s.notes.length = s.titles.length = s.menus.length = 0;
			await command("", ctx);
			return s;
		};
		/** Each pick selects the option containing it; running out of picks cancels. */
		s.rewind = (...picks) =>
			run((options) => {
				const pick = picks.shift();
				return pick && options.find((o) => o.includes(pick));
			});
		s.run = run;
		handlers.session_start({ reason }, ctx);
		return s;
	};
	w.fork = (s, sid, options = {}) => w.open(sid, { entries: s.branch().map((e) => ({ ...e })), reason: "fork", parent: s.file, ...options });
	return w;
}

test("every restore can be undone, not only the newest", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "orig");
	const s = w.open("s").prompt("p1");
	s.write("a", "agent");
	writeFileSync(w.file("a"), "HAND");
	await s.rewind("p1", "code only", "Restore 1");
	s.prompt("p2").write("c", "x");
	await s.rewind("p2", "code only", "Restore 1");
	assert.equal(w.get("c"), undefined);
	await s.rewind("Earlier versions", "rewinding to “p1”: a", "Restore 1");
	assert.equal(w.get("a"), "HAND");
	await s.rewind("Earlier versions", "rewinding to “p2”: c", "Restore 1");
	assert.equal(w.get("c"), "x");
});

test("a file skipped by a partial undo can still be brought back", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "A2");
	s.write("b", "B2");
	writeFileSync(w.file("b"), "HAND");
	await s.rewind("p1", "code only", "Restore 2");
	writeFileSync(w.file("b"), "other");
	await s.rewind("Undo", "Restore only the 1");
	assert.deepEqual([w.get("a"), w.get("b")], ["A2", "other"]);
	await s.rewind("Earlier versions", "p1", "Restore 1");
	assert.equal(w.get("b"), "HAND");
});

test("a restore that changed nothing does not hide the one before it", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "orig");
	const s = w.open("s").prompt("p1");
	s.write("a", "agent");
	writeFileSync(w.file("a"), "HAND");
	await s.rewind("p1", "code only", "Restore 1");
	mkdirSync(w.file("d"));
	writeFileSync(w.file("d/z"), "orig");
	s.prompt("p2").write("d/z", "q");
	rmSync(w.file("d"), { recursive: true });
	writeFileSync(w.file("d"), "in the way");
	await s.rewind("p2", "code only", "Restore 1");
	assert.match(s.notes.at(-1), /Restored 0 files[\s\S]*Not restored: d\/z/);
	assert.equal(loadEvents(join(w.store, "s")).filter((e) => e.batch).length, 2, "it had been backed up");
	await s.rewind("Undo the last code restore (1 file)", "Restore 1");
	assert.equal(w.get("a"), "HAND");
});

test("a restore made after a prompt that changed nothing belongs to that prompt", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	s.prompt("p2");
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(w.get("a"), undefined);
	await s.rewind("p2", "code only", "Restore 1");
	assert.equal(w.get("a"), "1");
});

test("a clock that steps back changes neither the range nor the order of the prompts", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "orig");
	const s = w.open("s").prompt("p1");
	s.write("a", "p1 work");
	w.clock.offset = -3600_000;
	s.prompt("p2").write("b", "p2 work");
	await s.rewind();
	assert.deepEqual(s.menus[0], ["2. p2  [1 file]", "1. p1  [2 files]"]);
	await s.rewind("p2", "code only", "Restore 1");
	assert.deepEqual([w.get("a"), w.get("b")], ["p1 work", undefined]);
	await s.rewind("Undo", "Restore 1");
	await s.rewind("p1", "code only", "Restore 2");
	assert.deepEqual([w.get("a"), w.get("b")], ["orig", undefined]);
});

test("a fork knows what happened before it, and nothing its parent did later", async (t) => {
	for (const reason of ["fork", "startup"]) {
		const w = world(t);
		writeFileSync(w.file("a"), "one");
		const parent = w.open("parent").prompt("p1");
		parent.write("a", "two");
		const child = w.fork(parent, "child", { reason });
		child.prompt("p2").write("a", "three");
		await parent.rewind("p1", "code only", "Restore 1");
		assert.equal(w.get("a"), "one");
		await child.rewind();
		assert.doesNotMatch(child.menus[0].join(), /↶/);
		child.write("a", "four");
		await child.rewind("p2", "code only", "Restore 1");
		assert.equal(w.get("a"), "two");
		await child.rewind("p1", "code only", "Restore 1");
		assert.equal(w.get("a"), "one");
	}
});

test("a fork made before its parent changed anything shares nothing with it", async (t) => {
	const w = world(t);
	const parent = w.open("parent").prompt("p1");
	const child = w.fork(parent, "child");
	parent.write("a", "1");
	await child.rewind();
	assert.deepEqual(child.menus[0], ["1. p1  [no file changes]"]);
});

test("a fork can undo a restore made just before it", async (t) => {
	const w = world(t);
	const parent = w.open("parent").prompt("p1");
	parent.write("a", "two");
	writeFileSync(w.file("a"), "HAND");
	await parent.rewind("p1", "code only", "Restore 1");
	const child = w.fork(parent, "child");
	const grandchild = w.fork(child, "grandchild");
	await grandchild.rewind("Undo", "Restore 1");
	assert.equal(w.get("a"), "HAND");
});

test("a snapshot that failed blocks the file instead of a later one standing in for it", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "one");
	const s = w.open("s").prompt("p1");
	writeFileSync(w.store, ""); // the store cannot be created
	s.write("a", "two");
	assert.match(s.notes.join(), /cannot restore a: its snapshot could not be saved/);
	unlinkSync(w.store);
	s.write("a", "three");
	await s.rewind("p1", "code only");
	assert.match(s.titles.at(-1), /skip +a \(its snapshot could not be saved[\s\S]*Nothing can be restored/);
	// and it is on disk by now, so a restart does not forget it
	const again = w.open("s", { entries: s.entries });
	await again.rewind("p1", "code only");
	assert.match(again.titles.at(-1), /skip +a/);
});

test("names of one hard-linked file go back together; names linked since are left alone", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "one");
	linkSync(w.file("a"), w.file("b"));
	writeFileSync(w.file("c"), "c1");
	writeFileSync(w.file("d"), "d1");
	const s = w.open("s").prompt("p");
	s.write("b", "two"); // sorts after "a", but came first
	s.write("a", "three");
	await s.rewind("p", "code only", "Restore 2");
	assert.deepEqual([w.get("a"), w.get("b"), statSync(w.file("a")).nlink], ["one", "one", 2]);
	assert.match(s.notes.at(-1), /Restored 2 files/);
	s.write("c", "c2");
	s.write("d", "d2");
	unlinkSync(w.file("d"));
	linkSync(w.file("c"), w.file("d"));
	await s.rewind("p", "code only");
	for (const name of "cd") assert.match(s.titles.at(-1), new RegExp(`skip +${name} \\(now a hard link`));
});

test("directories come back with their mode", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p");
	s.write("priv/deep/key", "k");
	chmodSync(w.file("priv"), 0o700);
	chmodSync(w.file("priv/deep"), 0o750);
	await s.rewind("p", "code only", "Restore 1");
	assert.equal(existsSync(w.file("priv")), false);
	await s.rewind("Undo", "Restore 1");
	assert.equal(w.get("priv/deep/key"), "k");
	assert.equal(statSync(w.file("priv")).mode & 0o777, 0o700);
	assert.equal(statSync(w.file("priv/deep")).mode & 0o777, 0o750);
});

test("keeps the file's group", { skip: process.getuid?.() !== 0 }, async (t) => {
	const w = world(t);
	for (const name of ["a", "gone"]) {
		writeFileSync(w.file(name), "one");
		chownSync(w.file(name), 0, 1000);
		chmodSync(w.file(name), 0o660);
	}
	const s = w.open("s").prompt("p");
	s.write("a", "two");
	s.write("gone", "two");
	unlinkSync(w.file("gone"));
	await s.rewind("p", "code only", "Restore 2");
	for (const name of ["a", "gone"]) {
		const st = statSync(w.file(name));
		assert.deepEqual([st.gid, st.mode & 0o777, w.get(name)], [1000, 0o660, "one"]);
	}
});

test("a symlink target that is not UTF-8 is refused out loud", { skip: process.platform !== "linux" }, async (t) => {
	const w = world(t);
	const target = Buffer.concat([Buffer.from(`${w.cwd}/b`), Buffer.from([0xff])]);
	writeFileSync(target, "orig");
	symlinkSync(Buffer.from([0x62, 0xff]), w.file("a"));
	const s = w.open("s").prompt("p");
	s.write("a", "agent");
	assert.match(s.notes.join(), /cannot restore a: symlink whose target is not valid UTF-8/);
	await s.rewind("p", "code only");
	assert.match(s.titles.at(-1), /Nothing can be restored/);
});

test("opening the menu reads each file once", { skip: process.platform !== "linux" }, async (t) => {
	const w = world(t);
	const s = w.open("s");
	const big = "x".repeat(1e6);
	for (let i = 0; i < 100; i++) s.prompt(`p${i}`).write(`f${i % 50}`, big + i);
	const bytesRead = () => Number(/rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))[1]);
	const before = bytesRead();
	await s.rewind();
	const mb = (bytesRead() - before) / 1e6;
	assert.ok(mb < 60, `${mb} MB read for 50 MB of files`);
});

test("a version overwritten in the middle of a prompt can be brought back", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	writeFileSync(w.file("a"), "HAND");
	s.write("a", "2");
	await s.rewind("Earlier versions", "a, changed in between and overwritten during “p1”", "Restore 1");
	assert.equal(w.get("a"), "HAND");
});

test("overwriting outside changes is never the default, and can be limited to the other files", async (t) => {
	const w = world(t);
	for (const name of ["a", "b"]) writeFileSync(w.file(name), "orig");
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	s.write("b", "1");
	await s.rewind("p1", "code only");
	assert.deepEqual(s.menus.at(-1), ["Restore 2 files", "Cancel"]);
	writeFileSync(w.file("b"), "HAND");
	await s.rewind("p1", "code only", "Restore only the 1 file not changed outside");
	assert.deepEqual(s.menus.at(-1), ["Cancel", "Restore only the 1 file not changed outside", "Restore 2 files, overwriting outside changes"]);
	assert.match(s.titles.at(-1), /revert +b +⚠ changed outside[\s\S]*Restoring overwrites those changes/);
	assert.deepEqual([w.get("a"), w.get("b")], ["orig", "HAND"]);
	assert.match(s.notes.at(-1), /Restored 1 file[\s\S]*Left 1 file untouched/);
});

test("a damaged snapshot is not restored", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "orig");
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	const [blob] = readdirSync(join(w.store, "s/blobs"));
	writeFileSync(join(w.store, "s/blobs", blob), "garbage");
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(w.get("a"), "1");
	assert.match(s.notes.at(-1), /Restored 0 files[\s\S]*Not restored: a \(snapshot is corrupted\)/);
	unlinkSync(join(w.store, "s/blobs", blob));
	await s.rewind("p1", "code only");
	assert.match(s.titles.at(-1), /skip +a \(snapshot is missing\)[\s\S]*Nothing can be restored/);
});

test("a file that changes while the confirmation is open is left alone", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "orig");
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	await s.run((options, title) => {
		if (/These files/.test(title)) writeFileSync(w.file("a"), "HAND");
		return options.find((o) => /p1|code only|^Restore 1/.test(o));
	});
	assert.equal(w.get("a"), "HAND");
	assert.match(s.notes.at(-1), /Not restored: a \(changed while you were deciding\)/);
});

test("does nothing while the agent works", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	s.idle = false;
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(s.menus.length, 0);
	assert.match(s.notes.join(), /Wait for the agent/);
	s.idle = true;
	await s.run((options, title) => {
		if (/These files/.test(title)) s.idle = false; // a queued message started it meanwhile
		return options.find((o) => /p1|code only|^Restore 1/.test(o));
	});
	assert.equal(w.get("a"), "1");
});

test("many prompts are shown a page at a time, newest first", async (t) => {
	const w = world(t);
	const s = w.open("s");
	for (let i = 1; i <= 40; i++) s.prompt(`prompt-${i}.`).write("a", `${i}`);
	await s.rewind("… older", "… newer", "… older", "… older", "prompt-3.", "code only", "Restore 1");
	const pages = s.menus.slice(0, 5).map((m) => m.filter((o) => /^\d/.test(o)).map((o) => parseInt(o)));
	assert.equal(pages[0][0], 40);
	assert.deepEqual(pages[2], pages[0]);
	assert.deepEqual([...pages[0], ...pages[3], ...pages[4]], Array.from({ length: 40 }, (_, i) => 40 - i));
	assert.equal(w.get("a"), "2");
});

test("a blocked call is settled at once, so what the user does next is not put down to the agent", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "orig");
	const s = w.open("s").prompt("p1");
	s.handlers.tool_call({ toolName: "write", toolCallId: "blocked", input: { path: "a" } }, s.ctx);
	s.handlers.tool_execution_end({ toolCallId: "blocked" }, s.ctx);
	writeFileSync(w.file("a"), "HAND");
	s.handlers.agent_end({}, s.ctx);
	await s.rewind();
	assert.match(s.menus[0][0], /no file changes/);
	s.handlers.tool_call({ toolName: "write", toolCallId: "aborted", input: { path: "c" } }, s.ctx);
	writeFileSync(w.file("c"), "agent");
	s.handlers.agent_end({}, s.ctx);
	await s.rewind("p1", "code only");
	assert.deepEqual(s.menus.at(-1), ["Restore 1 file", "Cancel"]);
});

test("asks other extensions' requests to open the picker through the command, once, and only when idle", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	let close;
	s.ctx.ui.select = () => new Promise((r) => (close = r));
	const emit = () => s.bus["oppi:open-rewind"]({ ctx: s.ctx });
	s.idle = false;
	await emit();
	assert.equal(s.sent.length, 0);
	s.idle = true;
	await emit();
	await emit();
	assert.deepEqual(s.sent, [["/rewind", { expandPromptTemplates: true }]]);
	close();
	await s.running;
	s.ctx.mode = "rpc";
	await emit();
	s.ctx.mode = "tui";
	await s.bus["oppi:open-rewind"](undefined);
	assert.equal(s.sent.length, 1);
	s.handlers.session_shutdown({}, s.ctx);
	assert.equal(s.bus["oppi:open-rewind"], undefined);
});

test("without command access the picker offers the code and points to /rewind", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	delete s.ctx.navigateTree;
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(w.get("a"), undefined);
	assert.deepEqual(s.menus[1], ["Restore code only", "Cancel"]);
	assert.match(s.titles[1], /Type \/rewind to restore the conversation/);
});

// ---------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------

test("never changes the mode of a directory it did not create, nor stores through a link", (t) => {
	const w = world(t);
	mkdirSync(w.store);
	chmodSync(w.store, 0o1777);
	const s = w.open("s").prompt("p");
	s.write("a", "1");
	assert.equal(statSync(w.store).mode & 0o7777, 0o1777);
	assert.equal(statSync(join(w.store, "s")).mode & 0o777, 0o700);
	mkdirSync(join(w.root, "elsewhere"));
	symlinkSync(join(w.root, "elsewhere"), join(w.store, "s2"));
	writeFileSync(w.file("a"), "x");
	const s2 = w.open("s2").prompt("p");
	s2.write("a", "2");
	assert.match(s2.notes.join(), /cannot restore a/);
	assert.equal(readdirSync(join(w.root, "elsewhere")).includes("log.jsonl"), false);
});

test("pruning removes only what it can prove is its own", (t) => {
	const w = world(t);
	const old = new Date(Date.now() - 40 * DAY);
	const make = (name, log, blob) => {
		mkdirSync(join(w.store, name, "blobs"), { recursive: true });
		writeFileSync(join(w.store, name, "log.jsonl"), log);
		blob?.(join(w.store, name, "blobs", "a".repeat(64)));
		utimesSync(join(w.store, name, "log.jsonl"), old, old);
	};
	const ours = `${JSON.stringify({ t: "before", id: "x", ts: 1, entry: null, lex: "/x", path: "/x", state: { k: "absent" } })}\n`;
	make("training", '{"training":"run"}\n');
	make("empty", "");
	make("mixed", `${ours}my notes\n`);
	make("nested", ours, (b) => (mkdirSync(b), writeFileSync(join(b, "thesis.txt"), "x")));
	make("linked", ours, (b) => symlinkSync(w.cwd, b));
	make("annotated", `${ours}my notes\n`, (b) => writeFileSync(b, "x"));
	writeFileSync(join(w.store, "annotated/oppi-rewind.json"), '{"oppi-rewind":2,"session":"annotated"}');
	make("copied", ours);
	writeFileSync(join(w.store, "copied/oppi-rewind.json"), '{"oppi-rewind":2,"session":"another"}');
	make("previous-version", ours, (b) => writeFileSync(b, "x"));
	renameSync(join(w.store, "mixed"), join(w.root, "outside"));
	symlinkSync(join(w.root, "outside"), join(w.store, "mixed"));
	const before = readdirSync(w.store).filter((n) => n !== "previous-version");
	prune(w.store, "none");
	assert.equal(existsSync(join(w.store, "previous-version")), true, "a week's notice first");
	prune(w.store, "none", Date.now() + 8 * DAY);
	assert.deepEqual(readdirSync(w.store).sort(), before.sort());
	assert.equal(existsSync(join(w.root, "outside", "log.jsonl")), true);
});

test("pruning survives a wrong clock and spares the sessions a fork or a running oppi needs", (t) => {
	const w = world(t);
	const parent = w.open("parent").prompt("p");
	parent.write("a", "1");
	const child = w.fork(parent, "child");
	child.prompt("p2").write("a", "2");
	child.handlers.session_shutdown({}, child.ctx);
	parent.handlers.session_shutdown({}, parent.ctx);
	prune(w.store, "other", Date.now() + 400 * DAY); // clock far ahead for a while
	prune(w.store, "other", Date.now() + 402 * DAY);
	prune(w.store, "other", Date.now() + 40 * DAY); // back: starts over
	assert.deepEqual(readdirSync(w.store), ["child", "parent"]);
	prune(w.store, "child", Date.now() + 90 * DAY);
	prune(w.store, "child", Date.now() + 99 * DAY);
	assert.deepEqual(readdirSync(w.store), ["child", "parent"]);

	const solo = w.open("solo").prompt("p");
	solo.write("b", "1");
	solo.handlers.session_shutdown({}, solo.ctx);
	for (const at of [400, 40, 48]) {
		assert.equal(existsSync(join(w.store, "solo")), true);
		prune(w.store, ["child", "parent"], Date.now() + at * DAY);
	}
	assert.equal(existsSync(join(w.store, "solo")), false, "a week after the clock was set right");

	const sleeper = spawn(process.execPath, ["-e", "setInterval(()=>{},1e4)"], { stdio: "ignore" });
	try {
		writeFileSync(join(w.store, "child", `pid-${sleeper.pid}`), "");
		prune(w.store, "other", Date.now() + 200 * DAY);
		prune(w.store, "other", Date.now() + 209 * DAY);
		assert.deepEqual(readdirSync(w.store), ["child", "parent"]);
		const again = w.open("child", { entries: child.entries });
		assert.match(again.notes.join(), /also open in another oppi/);
		again.handlers.session_shutdown({}, again.ctx);
	} finally {
		sleeper.kill();
	}
	rmSync(join(w.store, "child", `pid-${sleeper.pid}`), { force: true });
	for (const at of [300, 309, 318, 327]) prune(w.store, "other", Date.now() + at * DAY);
	assert.deepEqual(readdirSync(w.store), []);
});

test("a fork of an expired session still finds its parent's snapshots", async (t) => {
	const w = world(t);
	writeFileSync(w.file("a"), "one");
	const parent = w.open("parent").prompt("p1");
	parent.write("a", "two");
	parent.handlers.session_shutdown({}, parent.ctx);
	const old = new Date(Date.now() - 40 * DAY);
	utimesSync(join(w.store, "parent/log.jsonl"), old, old);
	for (const offset of [0, 8 * DAY]) {
		w.clock.offset = offset;
		const child = w.fork(parent, "child", { reason: "startup" });
		await child.rewind();
		assert.match(child.menus[0][0], /1 file/);
		if (offset) {
			await child.rewind("p1", "code only", "Restore 1");
			assert.equal(w.get("a"), "one");
		}
	}
});

test("a relative OPPI_REWIND_DIR does not land in the project", (t) => {
	const w = world(t);
	process.env.PI_CODING_AGENT_DIR = join(w.root, "agent");
	process.env.OPPI_REWIND_DIR = "snaps";
	try {
		mkdirSync(join(w.cwd, "snaps/s"), { recursive: true });
		writeFileSync(join(w.cwd, "snaps/s/log.jsonl"), "");
		const s = w.open("s").prompt("p");
		s.write("a", "1");
		assert.equal(existsSync(join(w.root, "agent/snaps/s/log.jsonl")), true);
		assert.equal(readFileSync(join(w.cwd, "snaps/s/log.jsonl"), "utf8"), "");
		assert.match(s.notes.join(), /relative/);
	} finally {
		delete process.env.PI_CODING_AGENT_DIR;
	}
});

test("two processes on one session: each skips what the other changed since, until it reloads", async (t) => {
	const w = world(t);
	const one = w.open("s").prompt("p1");
	one.write("a", "1");
	const two = w.open("s", { entries: [...one.entries] });
	two.prompt("q").write("a", "2");
	writeFileSync(w.file("b"), "orig");
	two.write("b", "2");
	one.prompt("p2").write("c", "3");
	await one.rewind("p2", "code only", "Restore 1");
	assert.match(one.titles.at(-1), /skip +b \(changed by another oppi process[\s\S]*delete +c/);
	assert.deepEqual([w.get("a"), w.get("b"), w.get("c")], ["2", "2", undefined]);
	const merged = w.open("s", { entries: [one.entries[0], two.entries[1], { ...one.entries[1] }] });
	await merged.rewind("q", "code only", "Restore 2");
	assert.deepEqual([w.get("a"), w.get("b")], ["1", "orig"]);
});

test("logs of the previous version: calls work, restores of unknown position block instead of guessing", async (t) => {
	const w = world(t);
	const s = w.open("s").prompt("p1");
	s.write("a", "1");
	await s.rewind("p1", "code only", "Restore 1");
	await s.rewind("Undo", "Restore 1");
	s.prompt("p2").prompt("p3").write("a", "2");
	// what the previous version would have written
	const log = join(w.store, "s/log.jsonl");
	const lines = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	for (const e of lines) delete e.last;
	writeFileSync(log, lines.map((e) => `\n${JSON.stringify(e)}\n`).join(""));
	rmSync(join(w.store, "s/oppi-rewind.json"));
	await s.rewind("p3", "code only", "Restore 1");
	assert.equal(w.get("a"), "1");
	writeFileSync(w.file("a"), "x");
	await s.rewind("p2", "code only");
	assert.match(s.titles.at(-1), /skip +a \(restored by an older oppi/);
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(w.get("a"), undefined);
});

// ---------------------------------------------------------------------------------------------
// Full disk (needs a small file system of its own)
// ---------------------------------------------------------------------------------------------

function smallDisk(t) {
	const dir = mkdtempSync(join(tmpdir(), "rewind-disk-"));
	try {
		execFileSync("mount", ["-t", "tmpfs", "-o", "size=512k", "tmpfs", dir], { stdio: "ignore" });
	} catch {
		rmSync(dir, { recursive: true });
		t.skip("cannot mount a tmpfs");
		return;
	}
	t.after(() => execFileSync("umount", ["-l", dir]));
	const fill = (pages) => {
		const st = statfsSync(dir);
		writeFileSync(join(dir, "fill"), "z".repeat(Math.max(0, st.bavail - pages) * st.bsize));
	};
	return { dir, fill };
}

test("full disk under the store: reports what really happened and can still undo", async (t) => {
	const disk = smallDisk(t);
	if (!disk) return;
	const w = world(t, join(disk.dir, "store"));
	const s = w.open("s").prompt("p1");
	writeFileSync(w.file("a"), "orig");
	s.write("a", "agent".repeat(1000));
	// room for the backup and its log line, but not for the result's
	const log = join(w.store, "s/log.jsonl");
	const line = readFileSync(log, "utf8").split("\n").find(Boolean).length;
	appendFileSync(log, "\n".repeat(4096 + 4096 - (statSync(log).size % 4096) - line - 100));
	disk.fill(2);
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(w.get("a"), "orig");
	assert.match(s.notes.at(-1), /Restored 1 file[\s\S]*log could not be updated/);
	unlinkSync(join(disk.dir, "fill"));
	await s.rewind("Undo", "Restore 1");
	assert.equal(w.get("a"), "agent".repeat(1000));
	// no room for the backup at all: nothing is touched
	writeFileSync(w.file("a"), "HAND".repeat(3000));
	disk.fill(1);
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(w.get("a"), "HAND".repeat(3000));
	assert.match(s.notes.at(-1), /Restored 0 files[\s\S]*could not be backed up/);
});

test("full disk under the project: a file written in place is not touched unless the content fits", async (t) => {
	const disk = smallDisk(t);
	if (!disk) return;
	const w = world(t);
	const [h, h2] = ["h", "h2"].map((n) => join(disk.dir, n));
	writeFileSync(h, "H".repeat(100_000));
	linkSync(h, h2);
	const s = w.open("s").prompt("p1");
	s.call(h, () => writeFileSync(h, "small"));
	disk.fill(2);
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(read(h), "small");
	assert.match(s.notes.at(-1), /Restored 0 files[\s\S]*ENOSPC/);
	truncateSync(h, 100_000); // as long as the original, but without the space for it
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(read(h), `small${"\0".repeat(99_995)}`);
	assert.match(s.notes.at(-1), /Restored 0 files[\s\S]*ENOSPC/);
	unlinkSync(join(disk.dir, "fill"));
	await s.rewind("p1", "code only", "Restore 1");
	assert.equal(read(h2), "H".repeat(100_000));
});

// ---------------------------------------------------------------------------------------------
// Random histories. OPPI_REWIND_FUZZ=<how many> [OPPI_REWIND_SEED=<first>] for longer runs.
// ---------------------------------------------------------------------------------------------

function random(seed) {
	let x = seed * 2654435761 + 1;
	const next = () => {
		x = (x + 0x6d2b79f5) | 0;
		let r = Math.imul(x ^ (x >>> 15), 1 | x);
		r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
		return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
	};
	return { chance: (p) => next() < p, below: (n) => Math.floor(next() * n), of: (list) => list[Math.floor(next() * list.length)] };
}

/** Files, hard links and directories under `dir`, and a way to put exactly those back. */
function saveTree(dir) {
	const nodes = [];
	const walk = (d) => {
		for (const name of readdirSync(d)) {
			const path = join(d, name);
			const st = lstatSync(path);
			if (st.isDirectory()) {
				nodes.push({ path, mode: st.mode & 0o7777 });
				walk(path);
			} else nodes.push({ path, mode: st.mode & 0o7777, ino: st.ino, data: readFileSync(path), times: [st.atime, st.mtime] });
		}
	};
	walk(dir);
	return () => {
		for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true });
		const made = new Map();
		for (const n of nodes) {
			if (!n.data) mkdirSync(n.path, { mode: n.mode });
			else if (made.has(n.ino)) linkSync(made.get(n.ino), n.path);
			else {
				writeFileSync(n.path, n.data, { mode: n.mode });
				utimesSync(n.path, ...n.times);
				made.set(n.ino, n.path);
			}
		}
	};
}

/** The random histories write a lot: keep them off the disk where possible. */
const scratch = process.env.TMPDIR || !existsSync("/dev/shm") ? tmpdir() : "/dev/shm";
const PATHS = ["a", "b", "d/c", "d/e/f", "h1", "h2"];
const stats = { histories: 0, steps: 0, rewinds: 0, obligations: 0, exact: 0, warned: 0, explored: 0 };

async function history(t, seed) {
	const r = random(seed);
	const w = world(t, undefined, scratch);
	process.env.OPPI_REWIND_MAX_FILE_BYTES = "300";
	const trace = [];
	const fail = (message) => assert.fail(`seed ${seed}: ${message}\n${trace.join("\n")}`);
	const contents = () => new Map(PATHS.map((p) => [p, w.get(p)]));
	let n = 0;
	/** content -> why it must stay recoverable */
	const owed = new Map();
	/** content -> prompt of the agent call that wrote it */
	const writtenIn = new Map();
	const views = [];
	const lineage = new Map(); // sid -> events in order, as this test saw them
	const mixed = new Set(); // sessions opened twice: only recoverability is checked there
	let nextSession = 0;
	let nextPrompt = 0;

	const hand = (p) => {
		const text = `hand ${++n}${r.chance(0.08) ? "x".repeat(400) : ""}`;
		mkdirSync(join(w.file(p), ".."), { recursive: true });
		writeFileSync(w.file(p), text);
		return text;
	};
	for (const p of ["a", "d/c", "h1"]) if (r.chance(0.8)) hand(p);
	if (w.get("h1")) linkSync(w.file("h1"), w.file("h2"));
	const start = (options) => {
		const s = w.open(options.sid ?? `s${nextSession++}`, options);
		views.push(s);
		return s;
	};
	const lastOf = (s) => s.entries.at(-1)?.id;
	const log = (s) => {
		if (!lineage.has(s.sid)) lineage.set(s.sid, []);
		return lineage.get(s.sid);
	};
	start({}).prompt(`q${nextPrompt++}`);

	/** What rewinding `s` to `prompt` should leave in each file: its content before the first event since then. */
	const expected = (s, prompt) => {
		const index = (id) => s.entries.findIndex((e) => e.id === id);
		const out = new Map();
		let run = -1;
		for (const e of log(s)) {
			run = Math.max(run, index(e.last));
			if (run < index(prompt)) continue;
			const known = out.get(e.path) ?? { before: e.before, changed: false };
			known.changed ||= e.after !== e.before || !!e.crash; // no result on record: assumed to have changed it
			out.set(e.path, known);
		}
		return out;
	};
	/** Everything `act` overwrote must stay recoverable, unless this call warned about that very file. */
	const watch = async (s, what, act, agent) => {
		const before = contents();
		s.notes.length = 0;
		await act();
		const after = contents();
		for (const [p, old] of before) {
			if (old === undefined || old === after.get(p)) continue;
			if (agent && writtenIn.has(old) && writtenIn.get(old) === s.leaf) continue; // the agent's own draft
			if (agent && s.notes.some((m) => /cannot restore|may forget/.test(m))) stats.warned++;
			else if (!owed.has(old)) owed.set(old, `${p} overwritten by ${what} (step ${trace.length})`);
		}
		return { before, after };
	};
	const record = (s, change, extra = {}) => {
		for (const p of PATHS) {
			const [before, after] = [change.before.get(p), change.after.get(p)];
			if (before !== after || p === extra.touched) log(s).push({ path: p, last: lastOf(s), entry: s.leaf, before, after, batch: extra.batch, crash: extra.crash });
		}
	};
	const choose = async (s, picks) => {
		let step = 0;
		let menu;
		await s.run((options, title) => {
			if (step === 0) menu = options;
			const pick = picks[step++];
			const chosen = typeof pick === "function" ? pick(options, title) : pick && options.find((o) => o.includes(pick));
			return chosen;
		});
		return menu;
	};
	const all = (options) => options.findLast((o) => /^Restore \d/.test(o));
	const some = (options) => options.find((o) => /^Restore only/.test(o)) ?? all(options);

	const steps = 12 + r.below(30);
	for (let i = 0; i < steps; i++) {
		stats.steps++;
		const s = r.chance(0.8) ? views.at(-1) : r.of(views);
		const p = r.of(PATHS);
		const kind = r.below(100);
		if (kind < 14) {
			s.prompt(`q${nextPrompt++}`);
			trace.push(`${s.sid}: prompt ${lastOf(s)}`);
		} else if (kind < 45) {
			const failed = r.chance(0.1);
			const crash = r.chance(0.06);
			const text = `agent ${++n}`;
			trace.push(`${s.sid}: agent ${failed ? "fails on" : "writes"} ${p} "${text}"${crash ? " and crashes" : ""}`);
			const change = await watch(s, `agent "${text}"`, () => {
				const act = () => {
					if (failed) return;
					mkdirSync(join(w.file(p), ".."), { recursive: true });
					writeFileSync(w.file(p), text);
					writtenIn.set(text, s.leaf);
				};
				if (!crash) return s.call(p, act);
				s.handlers.tool_call({ toolName: "write", toolCallId: `x${n}`, input: { path: p } }, s.ctx);
				act();
			}, true);
			if (!s.notes.some((m) => /cannot restore/.test(m))) record(s, change, { touched: p, crash });
			else log(s).push({ path: p, last: lastOf(s), entry: s.leaf, before: change.before.get(p), after: change.after.get(p) });
			if (crash) {
				views.splice(views.indexOf(s), 1);
				start({ sid: s.sid, entries: s.entries, leaf: s.leaf, parent: s.parent });
			}
		} else if (kind < 63) {
			if (r.chance(0.2)) {
				rmSync(w.file(p), { force: true });
				trace.push(`hand: delete ${p}`);
			} else trace.push(`hand: ${p} = "${hand(p).slice(0, 12)}"`);
		} else if (kind < 78) {
			const id = r.of(s.entries).id;
			const want = expected(s, id);
			const partial = r.chance(0.2);
			const what = r.chance(0.6) ? "code only" : "code and conversation";
			trace.push(`${s.sid}: rewind to ${id}, ${what}${partial ? ", only unchanged" : ""}`);
			let confirmed = false;
			const change = await watch(s, `rewind to ${id}`, () => {
				let more = 0;
				return s.run((options, title) => {
					if (/^Rewind to/.test(title)) return options.find((o) => o.includes(`. ${id} `)) ?? (more++ < 9 ? options.find((o) => o.startsWith("… older")) : undefined);
					if (/^Before/.test(title)) return options.find((o) => o.includes(what));
					confirmed = true;
					return (partial ? some : all)(options);
				});
			});
			record(s, change, { batch: true });
			stats.rewinds++;
			const said = s.notes.join("\n") + s.titles.join("\n");
			if (confirmed && !partial && !mixed.has(s.sid)) {
				for (const [path, { before, changed }] of want) {
					if (path.startsWith("h") || new RegExp(`(Not restored:|skip +) ?${path} `).test(said)) continue;
					stats.exact++;
					const got = change.after.get(path);
					if (changed ? got !== before : got !== change.before.get(path)) {
						fail(`after rewinding to ${id}, ${path} is ${got}, not ${changed ? before : change.before.get(path)}\n${said}`);
					}
				}
			}
		} else if (kind < 87) {
			const change = await watch(s, "undo", async () => {
				const deep = r.chance(0.5);
				await choose(s, deep ? ["Earlier versions", (o) => r.of(o), all, all] : ["↶ Undo", r.chance(0.3) ? some : all]);
			});
			trace.push(`${s.sid}: undo -> ${s.notes.join(" | ").split("\n").join(" ")}`);
			record(s, change, { batch: true });
			stats.rewinds++;
		} else if (kind < 92) {
			const at = r.chance(0.5) ? s.leaf : r.of(s.entries).id;
			const keep = s.leaf;
			s.leaf = at;
			const reason = r.chance(0.8) ? "fork" : "startup";
			s.handlers.session_shutdown({}, s.ctx); // Pi closes a session before it opens the fork
			const child = w.fork(s, `s${nextSession++}`, { reason });
			s.leaf = keep;
			// "startup" stands for a fork made by an older version, with no record of when: only prompts tell
			if (reason === "startup") for (const v of views) if (v.sid === s.sid) v.prompt(`q${nextPrompt++}`);
			views.push(child);
			trace.push(`${child.sid}: forked from ${s.sid} at ${at} (${child.entries.length} prompts)`);
			const has = new Set(child.entries.map((e) => e.id));
			const shared = log(s).filter((e) => (e.batch ? reason === "fork" && has.has(e.last) : has.has(e.entry)));
			lineage.set(child.sid, shared.map((e) => (has.has(e.last) ? e : { ...e, last: e.entry })));
			if (mixed.has(s.sid)) mixed.add(child.sid);
			if (!child.entries.length) child.prompt(`q${nextPrompt++}`);
		} else if (kind < 95) {
			w.clock.offset = (r.below(96) - 60) * DAY;
			trace.push(`clock: ${w.clock.offset / DAY} days`);
		} else if (kind < 97) {
			trace.push(`${s.sid}: restart`);
			s.handlers.session_shutdown({}, s.ctx);
			views.splice(views.indexOf(s), 1);
			start({ sid: s.sid, entries: s.entries, leaf: s.leaf, parent: s.parent, reason: "startup" });
		} else if (kind < 98) {
			trace.push(`${s.sid}: opened a second time`);
			mixed.add(s.sid);
			start({ sid: s.sid, entries: [...s.entries], leaf: s.leaf, parent: s.parent });
		} else {
			trace.push(`${s.sid}: the store fails for one write to ${p}`);
			const blobs = join(w.store, s.sid, "blobs");
			const had = existsSync(blobs);
			if (had) renameSync(blobs, `${blobs}-away`);
			mkdirSync(join(w.store, s.sid), { recursive: true });
			writeFileSync(blobs, "");
			const change = await watch(s, "agent without store", () => {
				s.write(p, `agent ${++n}`);
				writtenIn.set(`agent ${n}`, s.leaf);
			}, true);
			if (change.before.get(p) !== undefined && !s.notes.length) fail("no warning for a failed snapshot");
			unlinkSync(blobs);
			if (had) renameSync(`${blobs}-away`, blobs);
			log(s).push({ path: p, last: lastOf(s), entry: s.leaf, before: change.before.get(p), after: change.after.get(p) });
		}
		const litter = readdirSync(w.cwd, { recursive: true }).filter((f) => f.includes(".rewind-"));
		if (litter.length) fail(`left ${litter}`);
	}

	for (const v of views) v.handlers.session_shutdown({}, v.ctx);
	// Everything owed must be on disk or behind some menu entry of a session, opened afresh.
	stats.histories++;
	stats.obligations += owed.size;
	w.clock.offset = 0;
	const have = new Set(contents().values());
	const missing = () => [...owed.keys()].filter((c) => !have.has(c));
	const byId = new Map(views.flatMap((v) => v.entries).map((e) => [e.id, e]));
	// a file too large to back up is never overwritten; what it hides comes back once it is out of the way
	for (const p of PATHS) if (w.get(p)?.length > 300) unlinkSync(w.file(p));
	const undoTree = saveTree(w.root);
	for (const sid of new Set(views.map((v) => v.sid))) {
		const mine = views.filter((v) => v.sid === sid);
		const ids = [...new Set(mine.flatMap((v) => v.entries.map((e) => e.id)))].sort((a, b) => a.slice(1) - b.slice(1));
		const entries = ids.map((id) => byId.get(id));
		const again = () => w.open(sid, { entries, leaf: mine[0].leaf, parent: mine[0].parent });
		/** every path of answers through the menus, down to the confirmation */
		const paths = [[]];
		while (paths.length && missing().length) {
			const path = paths.pop();
			let step = 0;
			let options;
			let wrote = false;
			await again().run((o, title) => {
				if (step < path.length) return path[step++];
				const yes = /current files are backed up first/.test(title) && all(o);
				if (yes) wrote = true;
				else options ??= step === path.length && !/^These|^Undo|^Bring back the/.test(title) ? o : [];
				return yes || undefined;
			});
			stats.explored++;
			if (wrote) for (const c of contents().values()) have.add(c);
			else for (const o of options ?? []) if (!/^Cancel|conversation|newer/.test(o)) paths.push([...path, o]);
			undoTree();
		}
	}
	const lost = missing();
	if (lost.length) fail(`unrecoverable: ${lost.map((c) => `"${c}" (${owed.get(c)})`).join(", ")}`);
}

const runs = Number(process.env.OPPI_REWIND_FUZZ ?? 100);
const firstSeed = Number(process.env.OPPI_REWIND_SEED ?? 1);
test(`${runs} random histories: rewinds are exact and nothing is lost without a warning`, async (t) => {
	for (let seed = firstSeed; seed < firstSeed + runs; seed++) {
		const cleanup = [];
		try {
			await history({ after: (f) => cleanup.push(f) }, seed);
		} catch (error) {
			if (!error.message.startsWith("seed ")) error.message = `seed ${seed}: ${error.message}`;
			throw error;
		} finally {
			for (const f of cleanup) f();
		}
	}
	t.diagnostic(JSON.stringify(stats));
	if (runs >= 50) assert.ok(stats.obligations > stats.histories && stats.exact > stats.histories, "the histories exercise something");
});
