// node --test tests/unit/attach.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = /^(@earendil-works\/|typebox)/.test(specifier) && /\/(extension|unit)\//.test(context.parentURL ?? "");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});
const a = await import("../../extension/attach.ts");
const { CombinedAutocompleteProvider, Editor, StdinBuffer, getKeybindings, setKeybindings, KeybindingsManager, TUI_KEYBINDINGS } = await import("@earendil-works/pi-tui");
setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.clipboard.pasteImage": { defaultKeys: "ctrl+v" }, "app.interrupt": { defaultKeys: "escape" } }));

const root = realpathSync(mkdtempSync(join(tmpdir(), "attach-test-")));
const cwd = join(root, "proj");
const outside = join(root, "other place");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
mkdirSync(join(cwd, "src/deep"), { recursive: true });
mkdirSync(join(cwd, "node_modules/junk"), { recursive: true });
mkdirSync(outside);
const lines = (n, word = "line") => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join("\n") + "\n";
writeFileSync(join(cwd, "app.py"), lines(40));
writeFileSync(join(cwd, "my file.md"), "spaced\n");
writeFileSync(join(cwd, "src/index.ts"), "index\n");
writeFileSync(join(cwd, "src/deep/Button.tsx"), "button\n");
writeFileSync(join(cwd, "node_modules/junk/index.js"), "junk\n");
writeFileSync(join(cwd, "notes#3"), "hash\n");
writeFileSync(join(cwd, "shot.png"), PNG);
writeFileSync(join(cwd, "big.txt"), lines(9000));
writeFileSync(join(cwd, "it's.txt"), "quote\n");
writeFileSync(join(outside, "far.txt"), "far\n");
after(() => rmSync(root, { recursive: true, force: true }));

const shared = globalThis[Symbol.for("oppi.attach")] ??= {};
const clean = () => shared.dir && rmSync(shared.dir, { recursive: true, force: true });
const fresh = () => (clean(), Object.assign(shared, { counter: 0, chips: new Map(), ambiguous: new Set(), pastes: [], unsure: new Map(), dir: undefined }));
beforeEach(fresh);
after(clean);

const found = (text, pastes) => a.findMentions(text, { cwd, home: root, pastes }).map((m) => `${m.path.slice(cwd.length + 1)}${m.range ? `:${m.range.start}-${m.range.end}` : ""}`);
const build = (text, options = {}) => a.build(text, shared, { cwd, home: root, budget: a.MAX_TOTAL, images: true, ...options });
const texts = (content) => content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
const images = (content) => content.filter((b) => b.type === "image").length;

test("mentions: paths, quotes, ranges, folders, punctuation", () => {
	assert.deepEqual(found("fix @app.py"), ["app.py"]);
	assert.deepEqual(found('see @"my file.md" and @my\\ file.md'), ["my file.md"]);
	assert.deepEqual(found("@app.py#10-20 @app.py#L10-L20 @app.py#L7 @app.py#9-2"), ["app.py:10-20", "app.py:7-7", "app.py:2-9"]);
	assert.deepEqual(found('@"my file.md"#1-2 @"my file.md#3-4"'), ["my file.md:1-2", "my file.md:3-4"]);
	assert.deepEqual(found("look in @src/ and @src/deep"), ["src", "src/deep"]);
	assert.deepEqual(found("Is it (@app.py)? Or @src/index.ts, @notes#3."), ["app.py", "src/index.ts", "notes#3"]);
	assert.deepEqual(found(`@~/proj/app.py @${cwd}/app.py @./app.py @../proj/app.py`), ["app.py"]);
	assert.deepEqual(found("看 @app.py，谢谢"), ["app.py"]);
});

test("mentions: what is not one", () => {
	assert.deepEqual(found("me@app.py git@src/index.ts npm i @types/node @earendil-works/pi @property @missing.py @ @/ @. @.. @~"), []);
	assert.deepEqual(found("```py\n@src\ndef f(): pass\n```\nthen @app.py"), ["app.py"]);
	assert.deepEqual(found('<file name="/x">\nsee @src/index.ts\n</file>\nread @app.py'), ["app.py"]);
});

test("pasted text never attaches, typed text around it does", () => {
	const log = `${lines(300)}see @src/index.ts\n@app.py broke`;
	assert.deepEqual(found(`why? @app.py\n${log}`, [log]), ["app.py"]);
	assert.deepEqual(found(log, [log]), []);
	// edited inline paste: the remaining lines still count as pasted
	assert.deepEqual(found("one\nsee @src/index.ts\nmine @app.py", ["zero\nsee @src/index.ts\ntwo"]), ["app.py"]);
	// completed by hand
	assert.deepEqual(found("see @src/index.ts", ["see @src"]), ["src/index.ts"]);
	assert.equal(a.editorText("a\r\nb\tc\x1b[106;5ud\x07"), "a\nb    c\nd");
	a.rememberPaste(shared, "@app.py");
	a.rememberPaste(shared, "nothing here");
	assert.deepEqual(shared.pastes, []);
	a.rememberPaste(shared, "x @app.py\r\ny");
	assert.deepEqual(shared.pastes, ["x @app.py\ny"]);
});

test("mentionFor round-trips", () => {
	for (const name of ["app.py", "my file.md", "src/deep", "it's.txt", "notes#3"]) assert.deepEqual(found(`x ${a.mentionFor(join(cwd, name), cwd)} y`), [name]);
	assert.equal(a.mentionFor(join(cwd, "src"), cwd), "@src/");
	assert.equal(a.mentionFor(join(outside, "far.txt"), cwd), `@"${outside}/far.txt"`);
	assert.equal(a.mentionFor(join(cwd, 'a"b'), cwd, false), undefined);
});

test("budget", () => {
	assert.deepEqual(a.shareBudget([10, 1000, 1000], 210), [10, 100, 100]);
	assert.deepEqual(a.shareBudget([10, 20], 210), [10, 20]);
	assert.equal(a.messageBudget(200_000, 0), a.MAX_TOTAL);
	assert.equal(a.messageBudget(32_000, 0), 32_000);
	assert.equal(a.messageBudget(200_000, 190_000), 20_000);
	assert.equal(a.messageBudget(undefined), a.MAX_TOTAL);
});

test("build: content for the model, one line each for the user", async () => {
	const built = await build("check @app.py#10-20 and @src/");
	assert.match(texts(built.content), /line 10\nline 11/);
	assert.doesNotMatch(texts(built.content), /line 21\b/);
	assert.match(texts(built.content), /index\.ts/);
	assert.equal(built.details.lines.length, 2);
	assert.match(built.details.lines[0], /^Attached app\.py \(lines 10-20/);
	assert.equal(await build("nothing @nowhere"), undefined);
});

test("build: total size is bounded", async () => {
	for (let i = 0; i < 4; i++) writeFileSync(join(cwd, `huge${i}.txt`), lines(9000, `file ${i}`));
	const built = await build("@huge0.txt @huge1.txt @huge2.txt @huge3.txt @app.py");
	assert.ok(Buffer.byteLength(texts(built.content)) < a.MAX_TOTAL * 1.05);
	assert.match(texts(built.content), /line 40/); // the small one is whole
	const small = await build("@big.txt", { budget: 4000 });
	assert.ok(Buffer.byteLength(texts(small.content)) < 6000);
	for (let i = 0; i < 4; i++) rmSync(join(cwd, `huge${i}.txt`));
});

test("build: at most five images, chips first", async () => {
	for (let i = 1; i <= 6; i++) a.addChip(shared, `s${i}.png`, { path: join(cwd, "shot.png") });
	const built = await build("[Image #1] [Image #2] [Image #3] [Image #4] [Image #5] [Image #6] @shot.png");
	assert.equal(images(built.content), 5);
	assert.equal(built.details.lines.filter((l) => l.startsWith("Not attached")).length, 2);
	assert.equal(built.details.chips.length, 5);
	for (const chip of built.details.chips) assert.equal(built.content[chip.block].type, "image");
});

test("build: text-only model gets words", async () => {
	a.addChip(shared, "shot.png", { path: join(cwd, "shot.png") });
	const built = await build("[Image #1] @shot.png", { images: false });
	assert.equal(images(built.content), 0);
	assert.equal(built.sawImage, true);
	assert.equal(built.details.lines.length, 2);
	assert.ok(built.details.lines.every((l) => /takes no images\. .*models\.json/.test(l)));
});

test("chips: a snapshot, unknown and pasted ones are ignored", async () => {
	const copy = join(cwd, "copy.png");
	writeFileSync(copy, PNG);
	a.addChip(shared, "copy.png", { path: copy });
	rmSync(copy);
	assert.equal(images((await build("[Image #1]")).content), 1);
	assert.equal(await build("[Image #7]"), undefined);
	shared.pastes.push("log says [Image #1] ok");
	assert.equal(await build("log says [Image #1] ok"), undefined);
});

test("chips: learned from the session; a clash attaches nothing", async () => {
	a.addChip(shared, "x.png", { path: join(cwd, "shot.png") });
	const built = await build("[Image #1]");
	const entries = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "[Image #1] and typed [Image #4]" }] } },
		{ type: "custom_message", customType: a.TYPE, content: built.content, details: built.details },
	];
	a.learnChips(shared, entries); // the same session again
	assert.equal(shared.ambiguous.size, 0);
	fresh();
	a.learnChips(shared, entries);
	assert.equal(images((await build("[Image #1]")).content), 1);
	assert.equal(a.addChip(shared, "", { bytes: PNG, extension: "png" }).n, 5);
	fresh();
	a.addChip(shared, "other.png", { path: join(cwd, "shot.png") });
	a.learnChips(shared, entries);
	const clash = await build("[Image #1]");
	assert.equal(clash.content.length, 0);
	assert.match(clash.warnings[0], /different image/);
});

test("Pi's own screenshot file is attached as an image", async () => {
	const path = join(tmpdir(), "pi-clipboard-01234567-89ab-cdef-0123-456789abcdef.png");
	writeFileSync(path, PNG);
	try {
		assert.equal(images((await build(`what is ${path}`)).content), 1);
	} finally {
		rmSync(path);
	}
});

test("drag and drop", () => {
	const drop = (text) => a.rewritePaste(text, shared, { cwd, home: root });
	assert.equal(drop(`${cwd}/app.py`), "@app.py ");
	assert.equal(drop(`'${cwd}/my file.md' `), '@"my file.md" ');
	assert.equal(drop(`file://${cwd}/my%20file.md\r\n`), '@"my file.md" ');
	assert.equal(drop(`${cwd}/shot.png ${cwd}/src`), "[Image #1] @src/ ");
	for (const text of ["src", "app.py", "/", `${cwd}/missing.py`, `see ${cwd}/app.py`, "hello", "", "@app.py"]) assert.equal(drop(text), undefined, text);
	assert.equal(shared.counter, 1);
});

test("lines under the user message", () => {
	assert.equal(a.attachedLine("a · b.ts · lines 1-2 of 9", "text"), "Attached a · b.ts (lines 1-2 of 9)");
	assert.equal(a.attachedLine("b.ts · lines 3-3 of 9", "text"), "Attached b.ts (line 3 of 9)");
	assert.equal(a.attachedLine(".env · withheld", "secret"), "Not attached: .env (withheld)");
});

test("clipboard", async () => {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	for (const tool of ["wl-paste", "xclip"]) {
		writeFileSync(join(bin, tool), "");
		chmodSync(join(bin, tool), 0o755);
	}
	const board = (types) => async (_file, args) => (args.includes("--list-types") || args.includes("TARGETS") ? Buffer.from(Object.keys(types).join("\n")) : types[args.at(-1)]);
	const read = (types, env = { PATH: bin, WAYLAND_DISPLAY: "w" }) => a.readClipboard(env, board(types), () => undefined);
	const uris = Buffer.from(`file://${cwd}/my%20file.md\r\nhttps://x.y/z\r\n`);
	assert.deepEqual(await read({ "image/png": PNG, "text/uri-list": uris }), { kind: "files", paths: [join(cwd, "my file.md")] });
	assert.deepEqual(await read({ "x-special/gnome-copied-files": Buffer.from(`copy\nfile://${cwd}/app.py\0`) }), { kind: "files", paths: [join(cwd, "app.py")] });
	assert.equal((await read({ "text/uri-list": Buffer.from("https://x.y/z.png"), "image/png": PNG })).kind, "image");
	assert.equal((await read({ "image/png": PNG }, { PATH: bin, DISPLAY: ":0" })).extension, "png");
	assert.deepEqual(await read({ "text/plain": Buffer.from("hi") }), { kind: "text", text: "hi" });
	assert.equal((await a.readClipboard({ PATH: bin, WAYLAND_DISPLAY: "w" }, async () => undefined)).kind, "empty");
	assert.equal((await read({}, { PATH: "/nonexistent", WAYLAND_DISPLAY: "w" })).kind, "unavailable");
	assert.equal((await a.readClipboard({ PATH: "", DISPLAY: ":0" }, undefined, () => ({ getImage: async () => PNG }))).kind, "image");
	assert.match(a.clipboardHelp("unavailable", { WAYLAND_DISPLAY: "w" }, cwd), /wl-clipboard/);
	assert.match(a.clipboardHelp("unavailable", { DISPLAY: ":0" }, cwd), /xclip/);
	assert.match(a.clipboardHelp("empty", { SSH_CONNECTION: "1.2.3.4 5 10.0.0.9 22" }, cwd), /scp FILE \S+@10\.0\.0\.9:/);
	assert.equal(a.looksDropped("/Users/zoe/Desktop/Screen Shot.png"), true);
	assert.equal(a.looksDropped("what is /home/x/a.png for?"), false);
});

test("stored attachments follow their message", () => {
	const user = { role: "user", content: [{ type: "text", text: "hey" }], timestamp: 5 };
	const other = { role: "user", content: "hey", timestamp: 6 };
	const stored = { content: [{ type: "text", text: "file" }], details: { lines: [] }, timestamp: 5, length: 3 };
	const out = a.withAttachments([other, user, { role: "assistant", content: [] }], [stored]);
	assert.deepEqual(out.map((m) => m.role), ["user", "user", "custom", "assistant"]);
	assert.equal(a.withAttachments([other], [stored]), undefined);
});

test(".gitignore rules and the walk", async () => {
	const ignored = (rules, path, directory = false) => a.ignoreRules(rules).reduce((r, rule) => ((directory || !rule.directory) && rule.matches(path) ? !rule.negated : r), false);
	assert.ok(ignored("*.log", "a/b.log"));
	assert.ok(!ignored("*.log\n!keep.log", "keep.log"));
	assert.ok(ignored("/dist", "dist") && !ignored("/dist", "a/dist"));
	assert.ok(ignored("build/", "a/build", true) && !ignored("build/", "a/build"));
	assert.ok(ignored("a/**/z", "a/z") && ignored("a/**/z", "a/b/c/z") && ignored("docs/**", "docs/x/y"));
	assert.ok(ignored("[ab]?.txt", "bz.txt") && !ignored("a.c", "abc"));
	const tree = join(root, "tree");
	mkdirSync(join(tree, "sub/out"), { recursive: true });
	for (const f of ["keep.txt", "x.log", "sub/out/o.txt", "sub/in.txt"]) writeFileSync(join(tree, f), "");
	writeFileSync(join(tree, ".gitignore"), "*.log\n");
	writeFileSync(join(tree, "sub/.gitignore"), "/out/\n");
	symlinkSync(tree, join(tree, "sub/loop"));
	assert.deepEqual((await a.walk(tree)).sort(), [".gitignore", "keep.txt", "sub/.gitignore", "sub/in.txt", "sub/loop"]);
	assert.equal((await a.walk(tree, { files: 1, ms: 1000 })).length, 1);
});

test("ranking", () => {
	const paths = ["src/", "src/button.ts", "lib/my-button.ts", "button/readme.md", "b/u/t/t/o/n", "zzz"];
	assert.deepEqual(a.rank(paths, "button").slice(0, 2), ["src/button.ts", "lib/my-button.ts"]);
	assert.ok(!a.rank(paths, "button").includes("zzz"));
	assert.equal(a.rank(paths, "sbtn")[0], "src/button.ts");
	assert.equal(a.rank(paths, "src")[0], "src/");
});

const complete = async (provider, text) => (await provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal }))?.items.map((i) => i.value) ?? null;

test("completion without fd, with /add-dir folders, and untouched with fd", async () => {
	let folders = [];
	const base = new CombinedAutocompleteProvider([], cwd, null);
	const make = (current, hasFd) => a.completionProvider(current, { cwd, index: new a.FileIndex(), folders: () => folders, hasFd });
	const provider = make(base, false);
	assert.equal(await complete(base, "@but"), null);
	assert.deepEqual(await complete(provider, "fix @but"), ["@src/deep/Button.tsx"]);
	assert.equal((await complete(provider, '@"my f'))[0], '@"my file.md"');
	assert.ok(!(await complete(provider, "@index")).some((v) => v.includes("node_modules")));
	assert.ok((await complete(provider, `@${cwd}/ap`)).includes(`@${cwd}/app.py`));
	assert.equal(await complete(provider, "mail me@but"), null);
	folders = [outside];
	assert.deepEqual(await complete(provider, "@far"), [`@"${outside}/far.txt"`]);
	assert.ok((await complete(provider, "@")).includes(`@"${outside}/"`));
	let calls = 0;
	const answer = { items: [{ value: "@x", label: "x" }], prefix: "@far" };
	const withFd = make({ getSuggestions: async () => (calls++, answer), applyCompletion: (...x) => base.applyCompletion(...x) }, true);
	assert.deepEqual(await complete(withFd, "@far"), ["@x", `@"${outside}/far.txt"`]);
	folders = [];
	assert.equal(await withFd.getSuggestions(["@far"], 0, 4, { signal: new AbortController().signal }), answer);
	assert.equal(calls, 2);
});

// ---- the extension itself, with Pi's real editor and input buffer -------------------------------

const theme = { borderColor: (s) => s, selectList: {} };
function load(mode = "tui", { entries = [], model = { id: "m", input: ["text", "image"], contextWindow: 200_000 } } = {}) {
	const bus = new Map();
	const h = { bus, handlers: {}, commands: {}, renderers: {}, notes: [], sent: [], entries: [...entries], listeners: [], widgets: 0 };
	a.default({
		events: { on: (name, handler) => (bus.set(name, handler), () => bus.delete(name)) },
		on: (name, handler) => (h.handlers[name] = handler),
		registerCommand: (name, command) => (h.commands[name] = command),
		registerMessageRenderer: (type, r) => (h.renderers[type] = r),
		registerEntryRenderer: (type, r) => (h.renderers[`entry:${type}`] = r),
		sendMessage: (message) => (h.sent.push(message), h.entries.push({ type: "custom_message", ...message })),
		appendEntry: (customType, data) => h.entries.push({ type: "custom", customType, data }),
	});
	h.editor = new Editor({ requestRender() {}, terminal: { rows: 40, columns: 100 } }, theme);
	h.editor.onSubmit = (text) => (h.submitted = text);
	h.focus = h.editor;
	h.status = [];
	h.ctx = {
		mode,
		cwd,
		model,
		hasPendingMessages: () => !!h.queued,
		getContextUsage: () => undefined,
		sessionManager: { getEntries: () => h.entries, getBranch: () => h.entries },
		ui: {
			notify: (text) => h.notes.push(text),
			setStatus: (_key, text) => h.status.push(text),
			getEditorText: () => h.editor.getText(),
			setEditorText: (text) => h.editor.setText(text),
			setWidget: (_key, factory) => factory && (h.widgets++, factory({ getFocusedComponent: () => h.focus, setFocus: (component) => (h.focus = component) })),
			onTerminalInput: (listener) => h.listeners.push(listener),
			addAutocompleteProvider: () => {},
		},
	};
	h.handlers.session_start({}, h.ctx);
	h.feed = (data) => {
		for (const listener of h.listeners) {
			const result = listener(data);
			if (result?.consume) return;
			data = result?.data ?? data;
		}
		h.focus?.handleInput?.(data);
	};
	h.buffer = new StdinBuffer();
	h.buffer.on("data", h.feed);
	h.buffer.on("paste", (content) => h.feed(`\x1b[200~${content}\x1b[201~`));
	h.type = (text) => h.buffer.process(text);
	h.paste = (text) => h.buffer.process(`\x1b[200~${text}\x1b[201~`);
	h.input = (text, extra = {}) => h.handlers.input({ text, source: "interactive", ...extra }, h.ctx);
	h.start = (prompt) => h.handlers.before_agent_start({ messageType: "user", prompt }, h.ctx);
	return h;
}

test("nothing outside the TUI", async () => {
	for (const mode of ["print", "json", "rpc"]) {
		const h = load(mode);
		assert.deepEqual([h.commands, h.listeners, h.widgets], [{}, [], 0]);
		assert.equal(await h.input("@app.py"), undefined);
		assert.equal(h.start("@app.py"), undefined);
		assert.equal(h.handlers.context({ messages: [{ role: "user", content: "@app.py", timestamp: 1 }] }, h.ctx), undefined);
	}
});

test("idle: the text is not touched, the files follow as one message", async () => {
	const h = load();
	assert.equal(await h.input("fix @app.py"), undefined);
	const { message } = h.start("fix @app.py");
	assert.match(texts(message.content), /line 40/);
	assert.equal(h.start("fix @app.py"), undefined); // once
	const drawn = h.renderers[a.TYPE](message, { outputPad: 1 }, { fg: (_c, t) => t }).render(80).join("\n");
	assert.match(drawn, /⎿ Attached app\.py \(40 lines/);
	assert.doesNotMatch(drawn, /line 40/);
	// a prompt that failed to start does not leak into the next one
	await h.input("one @app.py");
	await h.input("two");
	assert.equal(h.start("two"), undefined);
	assert.equal(h.start("one @app.py"), undefined);
	// extensions and templates
	assert.equal(await h.input("@app.py", { source: "extension" }), undefined);
	assert.equal(h.start("@app.py"), undefined);
	await h.input("/review @app.py");
	assert.ok(h.start("Review this: @app.py"));
});

test("steer and follow-up: stored behind the right message, in every later request", async () => {
	const h = load();
	h.queued = true;
	await h.input("first @app.py", { streamingBehavior: "steer" });
	await h.input("second @src/index.ts", { streamingBehavior: "followUp" });
	const second = { role: "user", content: [{ type: "text", text: "second @src/index.ts" }], timestamp: 20 };
	const messages = [{ role: "user", content: "start", timestamp: 1 }, second];
	h.handlers.message_start({ message: second }, h.ctx);
	assert.equal(h.entries.length, 0); // not before the user message is stored
	for (let i = 0; i < 2; i++) {
		const out = h.handlers.context({ messages }, h.ctx).messages;
		assert.equal(out.length, 3);
		assert.match(texts(out[2].content), /index/);
	}
	assert.equal(h.entries.length, 1);
	// resumed, also in print mode
	const later = load("print", { entries: JSON.parse(JSON.stringify(h.entries)) });
	assert.equal(later.handlers.context({ messages }, later.ctx).messages.length, 3);
});

test("text-only model: one warning", async () => {
	const h = load("tui", { model: { id: "plain", input: ["text"], contextWindow: 8000 } });
	await h.input("@shot.png");
	await h.input("@shot.png again");
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0], /plain takes no images/);
});

test("drop into the editor, also in pieces, but not into dialogs or commands", () => {
	const h = load();
	h.type("look");
	const whole = `\x1b[200~${cwd}/shot.png\x1b[201~`;
	for (let i = 0; i < whole.length; i += 7) h.buffer.process(whole.slice(i, i + 7));
	assert.equal(h.editor.getText(), "look [Image #1] ");
	h.type("\x7f");
	h.type("\x7f");
	assert.equal(h.editor.getText(), "look "); // the chip goes at once
	h.paste(`${cwd}/my file.md`);
	assert.equal(h.editor.getText(), 'look @"my file.md" ');
	h.editor.setText("");
	h.type("!cat ");
	h.paste(`${cwd}/app.py`);
	assert.equal(h.editor.getText(), `!cat ${cwd}/app.py`);
	const got = [];
	h.focus = { handleInput: (data) => got.push(data) };
	h.paste(`${cwd}/shot.png`);
	h.type("\x16");
	assert.deepEqual(got, [`\x1b[200~${cwd}/shot.png\x1b[201~`, "\x16"]);
	assert.equal(shared.counter, 1);
});

test("long pastes still collapse, and nothing in them is attached", async () => {
	const h = load();
	const log = `${lines(300)}@app.py`;
	h.type("why ");
	h.paste(log);
	assert.equal(h.editor.getText(), "why [paste #1 +301 lines]");
	h.paste(`${cwd}/src/index.ts`);
	assert.equal(h.editor.getText(), "why [paste #1 +301 lines] @src/index.ts ");
	h.type("\r");
	assert.equal(h.submitted, `why ${log} @src/index.ts`);
	await h.input(h.submitted);
	const { message } = h.start(h.submitted);
	assert.equal(message.details.lines.length, 1);
	assert.match(message.details.lines[0], /index\.ts/);
});

test("/add-dir", async () => {
	const h = load();
	const add = h.commands["add-dir"].handler;
	await add("../nowhere", h.ctx);
	assert.match(h.notes.pop(), /Not a folder/);
	await add('"../other place"', h.ctx);
	assert.equal(h.sent[0].details.path, outside);
	assert.match(h.sent[0].content, /outside the working directory/);
	await add("../other\\ place", h.ctx);
	assert.match(h.notes.pop(), /Already/);
	assert.equal(h.sent.length, 1);
	const resumed = load("tui", { entries: h.entries });
	await resumed.commands["add-dir"].handler("", resumed.ctx);
	assert.match(resumed.notes.pop(), /other place/);
});

test("temporary copies go when oppi quits", () => {
	const h = load();
	const { file } = a.addChip(shared, "", { bytes: PNG, extension: "png" });
	h.handlers.session_shutdown({ reason: "reload" });
	assert.ok(existsSync(file));
	h.handlers.session_shutdown({ reason: "quit" });
	assert.ok(!existsSync(file));
});

test("no list behind a finished mention, so Enter sends", async () => {
	for (const text of ["@app.py ", 'see @"my file.md" ', "@app.py#1-2  ", "(@src/ "]) assert.ok(a.afterMention(text), text);
	for (const text of ["@app.py", '@"my ', "@my\\ ", "me@app.py ", "@app.py and ", "hello "]) assert.ok(!a.afterMention(text), text);
	let calls = 0;
	const answer = { items: [{ value: ".git/", label: ".git/" }], prefix: "" };
	const pi = { getSuggestions: async () => (calls++, answer), applyCompletion: () => {} };
	for (const hasFd of [true, false]) {
		const provider = a.completionProvider(pi, { cwd, index: new a.FileIndex(), folders: () => [], hasFd });
		for (const force of [false, true]) assert.equal(await provider.getSuggestions(["@app.py "], 0, 8, { force, signal: new AbortController().signal }), null);
	}
	assert.equal(calls, 0);
});

test("phone: only an announced message counts, once, with its uploads", async () => {
	const agent = join(root, "agent");
	const uploads = join(agent, "oppi-remote", "uploads", "s1");
	mkdirSync(uploads, { recursive: true });
	const photo = join(uploads, `${"a".repeat(32)}.png`);
	const note = join(uploads, `${"b".repeat(32)}.txt`);
	writeFileSync(photo, PNG);
	writeFileSync(note, "from phone\n");
	symlinkSync(join(cwd, "app.py"), join(uploads, "link.txt"));
	assert.deepEqual(a.phoneUploads([photo, note, join(uploads, "link.txt"), join(cwd, "app.py"), `${uploads}/../../../../proj/app.py`, "x", 5], join(agent, "oppi-remote", "uploads")), [photo, note]);
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	try {
		const h = load();
		const phone = { source: "extension" };
		const announce = (text, files) => {
			const event = { text, files, handled: false };
			h.bus.get("oppi:user-message")(event);
			assert.equal(event.handled, true); // synchronously
		};
		await h.input("see @app.py", phone);
		assert.equal(h.start("see @app.py"), undefined);
		announce("see @app.py", [photo, note, join(cwd, "big.txt")]);
		await h.input("another extension @app.py", phone);
		assert.equal(h.start("another extension @app.py"), undefined);
		assert.equal(await h.input("see @app.py", phone), undefined);
		const { message } = h.start("see @app.py");
		assert.equal(images(message.content), 1);
		assert.match(texts(message.content), /from phone[^]*line 40/);
		assert.equal(message.details.lines.length, 3);
		assert.match(message.details.lines[1], /^Attached b+\.txt \(1 line, 11B, from your phone\)$/);
		await h.input("see @app.py", phone);
		assert.equal(h.start("see @app.py"), undefined); // announced once
		// remote.ts sent the image itself: not twice
		const image = { type: "image", data: PNG.toString("base64"), mimeType: "image/png" };
		announce("look", [photo]);
		assert.equal(await h.input("look", { ...phone, images: [image] }), undefined);
		assert.equal(images(h.start("look").message.content), 0);
		announce("both", [photo, note, photo]);
		assert.deepEqual(await h.input("both", { ...phone, images: [image, image] }), { action: "transform", text: "both", images: [] });
		assert.equal(images(h.start("both").message.content), 1);
		// the same text twice, different files
		announce("twin", [photo]);
		announce("twin", [note]);
		await h.input("twin", { ...phone, streamingBehavior: "steer" });
		h.queued = true;
		await h.input("twin", { ...phone, streamingBehavior: "steer" });
		assert.deepEqual([1, 2].map(() => images(h.start("twin").message.content)), [1, 0]);
		// mid-run
		h.queued = true;
		announce("steer", [note]);
		await h.input("steer", { ...phone, streamingBehavior: "steer" });
		const user = { role: "user", content: "steer", timestamp: 9 };
		h.handlers.message_start({ message: user }, h.ctx);
		assert.match(texts(h.handlers.context({ messages: [user] }, h.ctx).messages[1].content), /from phone/);
		h.handlers.session_shutdown({ reason: "reload" });
		assert.equal(h.bus.size, 0);
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	}
});

test("after a restart, a recalled prompt attaches only what it attached before", async () => {
	a.addChip(shared, "", { bytes: PNG, extension: "png" });
	const log = `Traceback:\nsee @src/index.ts now\n[Image #1]\n@app.py`;
	const text = `[Image #1] fix @app.py please\n${log}`;
	shared.pastes.push(log);
	const built = await build(text);
	assert.equal(built.details.lines.length, 2);
	const entries = JSON.parse(JSON.stringify([
		{ id: "1", type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } },
		{ id: "2", parentId: "1", type: "custom_message", timestamp: "2026-12-25T04:00:00.000Z", customType: a.TYPE, content: built.content, details: built.details },
		{ id: "3", parentId: "2", type: "message", message: { role: "user", content: "why: @src/index.ts", timestamp: 2 } },
	]));
	fresh();
	const h = load("tui", { entries });
	const names = async (prompt) => {
		h.notes.length = 0;
		await h.input(prompt);
		return h.start(prompt)?.message.details.lines.map((l) => l.replace(/^Attached | \(.*/g, "")) ?? [];
	};
	assert.deepEqual(await names(text), ["[Image #1]", "app.py"]);
	assert.match(h.notes[0], /Not attached: \[Image #1\], @src\/index\.ts, @app\.py\. .*pasted/);
	assert.deepEqual(await names(log), []);
	assert.deepEqual(await names("see @src/index.ts now, edited"), []); // one side still matches
	assert.deepEqual(await names("why: @src/index.ts"), []); // nothing on record: unsure
	assert.deepEqual(await names("[Image #1] fix @app.py please"), ["[Image #1]", "app.py"]);
	assert.deepEqual(await names("open @src/index.ts and @app.py"), ["src/index.ts", "app.py"]);
	assert.equal(h.notes.length, 0);
});

test("a paste that no longer fits in memory still does not attach", async () => {
	a.rememberPaste(shared, "old log @app.py");
	for (let i = 0; i < 100; i++) a.rememberPaste(shared, `x${i} @y`);
	assert.equal(shared.pastes.length, 100);
	assert.equal((await build("old log @app.py")).content.length, 0);
	for (let i = 0; i < 400; i++) a.addUnsure(shared.unsure, `${i} @app.py ${i}`);
	assert.equal(shared.unsure.get("@app.py").anywhere, true);
	assert.equal((await build("anything @app.py")).content.length, 0);
});

// CPU time, not wall time: a busy machine must not fail these.
const cpuMs = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
async function quick(work, limit = 1500) {
	const started = cpuMs();
	const result = await work();
	const used = cpuMs() - started;
	assert.ok(used < limit, `${Math.round(used)} ms`);
	return result;
}

test("hostile text takes linear time", async () => {
	const n = 100_000;
	const texts = ["`".repeat(n), "``` ".repeat(n), "@" + ".".repeat(n) + "a", "@a".repeat(n), "(@".repeat(n), '@"'.repeat(n), "@x#1".repeat(n), "@" + "#1".repeat(n), "@" + "\\ ".repeat(n), "[Image #1] ".repeat(n / 4), " ".repeat(n) + "x", "@nope ".repeat(n / 4), Array.from({ length: n / 4 }, (_, i) => `@n${i}`).join(" ")];
	for (const text of texts) {
		await quick(() => a.quotedSpans(text, ["not in there @x", text.slice(1, 5000)]));
		await quick(() => a.findMentions(text, { cwd }));
		await quick(() => a.addUnsure(new Map(), text));
		await quick(() => a.rememberPaste(shared, text));
		await quick(() => [a.afterMention(text), a.atPrefix(text), a.afterMention(`${text} `)]);
		await quick(() => a.looksDropped(text.slice(0, 1999)));
	}
	const log = Array.from({ length: 50_000 }, (_, i) => `line ${i} @a`).join("\n");
	await quick(() => a.quotedSpans(`${log}\nend`, [`start\n${log}`]));
});

test("many mentions: the work is bounded and the user is told", async () => {
	const many = await quick(() => build(Array.from({ length: 20_000 }, (_, i) => `@n${i}`).join(" ") + " @app.py"));
	assert.match(many.warnings[0], /Too many @mentions/);
	mkdirSync(join(cwd, "lots"), { recursive: true });
	const names = Array.from({ length: 60 }, (_, i) => `lots/f${i}.txt`);
	for (const name of names) writeFileSync(join(cwd, name), "x\n");
	const some = await build(names.map((name) => `@${name}`).join(" "));
	assert.equal(some.details.lines.length, 51);
	assert.match(some.details.lines[50], /too many/);
	assert.equal(some.warnings.length, 1);
	rmSync(join(cwd, "lots"), { recursive: true });
});

test("a hostile .gitignore cannot stall the walk", async () => {
	const tree = join(root, "evil");
	mkdirSync(tree);
	writeFileSync(join(tree, "a".repeat(200)), "");
	writeFileSync(join(tree, ".gitignore"), `${"*a".repeat(40)}b\n${"**/".repeat(30)}${"a*".repeat(40)}b\n${" ".repeat(100_000)}x\n${"*a*b\n".repeat(20_000)}`);
	assert.ok((await quick(() => a.walk(tree))).includes("a".repeat(200)));
});

test("names with control characters are never offered", async () => {
	const tree = join(root, "names");
	mkdirSync(tree);
	for (const name of ["x\x1b]0;T\x07red.md", "x\u202egnp.md", "xok.md", "x\u009b31m.md"]) writeFileSync(join(tree, name), "");
	const own = a.completionProvider(new CombinedAutocompleteProvider([], tree, null), { cwd: tree, index: new a.FileIndex(), folders: () => [], hasFd: false });
	assert.deepEqual(await complete(own, "@x"), ["@xok.md"]);
	assert.deepEqual(await complete(own, "@./x"), ["@./xok.md"]);
	const raw = { items: [{ value: "@a\x1b[2J", label: "a\x1b[2J" }, { value: "go", label: "go", description: "do\x1b]52;c;QQ\x07 it" }], prefix: "" };
	const fd = a.completionProvider({ getSuggestions: async () => raw, applyCompletion() {} }, { cwd: tree, index: new a.FileIndex(), folders: () => [], hasFd: true });
	assert.deepEqual((await fd.getSuggestions(["/g"], 0, 2, { signal: new AbortController().signal })).items, [{ value: "go", label: "go", description: "do ]52;c;QQ  it" }]);
	assert.equal(a.mentionFor(join(tree, "x\u009b31m.md"), tree, false), undefined);
	assert.doesNotMatch(a.scpHint({ SSH_CONNECTION: "1 2 3 4" }, "/a\x1b[2J"), /\x1b/);
});

test("oppi's own secrets: withheld by mention, drop and from the phone, except announced uploads", async () => {
	const agent = join(root, "agent2");
	const uploads = join(agent, "oppi-remote", "uploads", "s1");
	mkdirSync(uploads, { recursive: true });
	writeFileSync(join(uploads, "up.txt"), "hunter2\n");
	writeFileSync(join(uploads, "up.png"), PNG);
	writeFileSync(join(uploads, "key.pem"), "hunter2\n");
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	try {
		const kinds = (built) => built.details.lines.map((line) => line.startsWith("Not attached"));
		const typed = await build(`@${uploads}/up.txt @${uploads}/up.png`);
		assert.deepEqual(kinds(typed), [true, true]);
		assert.equal(images(typed.content), 0);
		assert.doesNotMatch(texts(typed.content), /hunter2/);
		assert.match(a.rewritePaste(join(uploads, "up.png"), shared, { cwd, home: root }), /^@/); // no copy as a chip
		const phone = await build("see", { files: [join(uploads, "up.txt"), join(uploads, "up.png"), join(uploads, "key.pem")] });
		assert.deepEqual(kinds(phone), [false, false, true]);
		assert.equal(images(phone.content), 1);
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	}
});

test("Esc while files are read takes the prompt back; other keys reach the editor", async () => {
	const h = load();
	const bin = join(root, "slow");
	mkdirSync(bin);
	writeFileSync(join(bin, "pdftotext"), "#!/bin/sh\n/bin/sleep 5\n", { mode: 0o755 });
	writeFileSync(join(cwd, "slow.pdf"), "%PDF-1.4\n");
	const path = process.env.PATH;
	process.env.PATH = bin;
	try {
		const text = "fix @slow.pdf";
		const sending = h.input(text);
		while (h.focus === h.editor) await new Promise((done) => setTimeout(done, 20));
		assert.match(h.status.at(-1), /esc to cancel/);
		h.feed("n");
		assert.equal(h.editor.getText(), "n");
		h.feed("\x7f");
		h.feed("\x1b");
		assert.deepEqual(await sending, { action: "handled" });
		assert.equal(h.editor.getText(), text);
		assert.equal(h.focus, h.editor);
		assert.equal(h.status.at(-1), undefined);
		assert.equal(h.start(text), undefined);
	} finally {
		process.env.PATH = path;
	}
});

test("renderers are there before session_start, for the redraw on /reload", () => {
	const types = [];
	const add = (type) => types.push(type);
	a.default({ on() {}, registerMessageRenderer: add, registerEntryRenderer: add });
	assert.deepEqual(types, [a.TYPE, a.TYPE, a.DIR_TYPE]);
});

test("a line range typed right after completing a mention belongs to it", async () => {
	const h = load();
	let provider;
	h.ctx.ui.addAutocompleteProvider = (make) => (provider = make(new CombinedAutocompleteProvider([], cwd, null)));
	h.handlers.session_start({}, h.ctx);
	const complete = (typed, value) => {
		h.editor.setText("");
		h.type(typed);
		const at = h.editor.getCursor();
		const done = provider.applyCompletion(h.editor.getText().split("\n"), at.line, at.col, { value, label: value }, typed.slice(typed.indexOf("@")));
		h.editor.setText(done.lines.join("\n"));
	};
	complete("see @app", "@app.py");
	assert.equal(h.editor.getText(), "see @app.py ");
	h.type("#2-3 ok");
	assert.equal(h.editor.getText(), "see @app.py#2-3 ok");
	complete("@my", '@"my file.md"');
	h.type("#1");
	assert.equal(h.editor.getText(), '@"my file.md"#1');
	// anything typed in between, or a space of one's own, is left alone
	complete("@app", "@app.py");
	h.type("x\x7f#2");
	assert.equal(h.editor.getText(), "@app.py #2");
	h.editor.setText("");
	h.type("@app.py #2");
	assert.equal(h.editor.getText(), "@app.py #2");
});

test("@./ and @../ are folders like any other", async () => {
	assert.match((await build("what is in @./ ?")).details.lines.join(), /^(?!Not )/);
	for (const none of ["@.", "@..", "@...", "a @ b", "@/"]) assert.equal(await build(none), undefined, none);
});
