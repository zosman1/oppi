// node --test tests/unit/setup.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const lock = new URL("../../lock/package.json", import.meta.url).href;
registerHooks({
	resolve(specifier, context, next) {
		const dependency = /^(@earendil-works\/|typebox)/.test(specifier) && context.parentURL?.includes("/extension/");
		return next(specifier, dependency ? { ...context, parentURL: lock } : context);
	},
});

globalThis[Symbol.for("oppi.chosenProviders")] = new Set();
const root = mkdtempSync(join(tmpdir(), "oppi-setup-"));
let dir;
let n = 0;
beforeEach(() => {
	dir = join(root, String(n++));
	mkdirSync(dir);
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	process.env.HF_TOKEN_PATH = join(dir, "hf token's");
	globalThis[Symbol.for("oppi.chosenProviders")].clear();
});
after(() => rmSync(root, { recursive: true, force: true }));

const setup = await import("../../extension/setup.ts");
const read = (name) => JSON.parse(readFileSync(join(dir, "agent", name), "utf8"));
const agentFile = (name, text) => {
	mkdirSync(join(dir, "agent"), { recursive: true });
	writeFileSync(join(dir, "agent", name), text);
};

async function server(body, status = 200) {
	const s = createServer((_req, res) => res.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body)));
	await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
	after(() => s.close());
	return s.address().port;
}
const models = (...ids) => ({ data: ids.map((id) => ({ id })) });

function load({ mode = "tui", answers = [], available = [], model, editor = "", auth = {}, entries = [], file, phone } = {}) {
	const handlers = {};
	const commands = {};
	const notes = [];
	const asked = [];
	const set = [];
	const state = { editor, available, aborted: 0 };
	// `phone` answers like the bridge: over pi.events, before the terminal menu is up or later
	const events = [];
	const emit = (name, data) => (events.push([name, data]), name === "oppi:dialog" && phone?.(data));
	const answer = async (title, detail) => {
		asked.push({ title, detail });
		const next = answers.shift();
		return typeof next === "function" ? next(detail) : next;
	};
	const ctx = {
		mode,
		model,
		cwd: dir,
		isProjectTrusted: () => true,
		abort: () => state.aborted++,
		sessionManager: { getEntries: () => entries, getBranch: () => entries, getSessionFile: () => file },
		ui: {
			select: answer,
			confirm: answer,
			notify: (text) => notes.push(text),
			getEditorText: () => state.editor,
			setEditorText: (text) => (state.editor = text),
		},
		modelRegistry: {
			hasConfiguredAuth: (m) => m.provider !== "unknown",
			getAvailable: () => state.available,
			getError: () => undefined,
			getProviderDisplayName: (p) => `The ${p}`,
			getProviderAuthStatus: (p) => ({ configured: true, source: "stored", ...auth[p] }),
			refresh: async () => {
				const found = [];
				if (existsSync(join(dir, "agent", "auth.json"))) found.push({ provider: "huggingface", id: "moonshotai/Kimi-K2.6" });
				if (existsSync(join(dir, "agent", "models.json")))
					for (const [provider, p] of Object.entries(read("models.json").providers))
						found.push(...(p.models ?? []).map((m) => ({ provider, id: m.id })));
				state.available = found;
			},
		},
	};
	setup.default({
		on: (name, handler) => (handlers[name] = handler),
		registerCommand: (name, command) => (commands[name] = command),
		setModel: async (m) => (set.push(`${m.provider}/${m.id}`), true),
		events: { emit },
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
	});
	const run = async () => {
		handlers.session_start({ reason: "new" }, ctx);
		await commands.setup?.handler("", ctx);
	};
	const send = (event) => handlers.input({ source: "interactive", text: "fix the bug", ...event }, ctx);
	return { handlers, commands, ctx, notes, asked, set, state, entries, events, run, send };
}
const choose = (word) => (/* detail: the option list */ options) => options.find((o) => o.includes(word));
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("does nothing outside the TUI", async () => {
	for (const mode of ["print", "json", "rpc"]) {
		const t = load({ mode });
		t.handlers.session_start({ reason: "startup" }, t.ctx);
		await tick();
		assert.deepEqual(Object.keys(t.commands), []);
		assert.equal(t.asked.length, 0);
	}
});

test("opens by itself only on startup without a usable model", async () => {
	const unknown = { provider: "unknown", id: "unknown" };
	for (const [options, reason, opens] of [
		[{ model: unknown }, "startup", 1],
		[{}, "startup", 1],
		[{ model: unknown }, "new", 0],
		[{ model: { provider: "anthropic", id: "x" } }, "startup", 0],
		[{ model: unknown, available: [{ provider: "openai", id: "x" }] }, "startup", 0],
	]) {
		const t = load(options);
		t.handlers.session_start({ reason }, t.ctx);
		assert.equal(t.asked.length, 0, "session_start must not wait on the menu");
		await tick();
		assert.equal(t.asked.length, opens);
		assert.ok(t.commands.setup);
	}
});

test("Anthropic and OpenAI prefill /login without clobbering typed text", async () => {
	for (const [word, command] of [["Anthropic", "/login anthropic"], ["OpenAI", "/login openai"]]) {
		const t = load({ answers: [choose(word)], available: [{ provider: "x", id: "y" }] });
		await t.run();
		assert.equal(t.state.editor, command);
	}
	const t = load({ answers: [choose("OpenAI")], available: [{ provider: "x", id: "y" }], editor: "my prompt" });
	await t.run();
	assert.equal(t.state.editor, "my prompt");
});

test("Hugging Face without a token file prefills /login and mentions credits", async () => {
	const t = load({ answers: [choose("Hugging Face")] });
	await t.run();
	assert.equal(t.state.editor, "/login huggingface");
	assert.ok(t.notes.some((x) => x.includes("no monthly Inference Providers credits")));
	assert.ok(!existsSync(join(dir, "agent", "auth.json")));
});

test("Hugging Face stores a reference to the token file, never the token", async () => {
	writeFileSync(process.env.HF_TOKEN_PATH, "hf_SECRET\n");
	agentFile("auth.json", JSON.stringify({ openai: { type: "api_key", key: "sk-keep" } }));
	chmodSync(join(dir, "agent", "auth.json"), 0o644);
	const t = load({ answers: [choose("Hugging Face"), true] });
	await t.run();
	const auth = read("auth.json");
	assert.equal(auth.openai.key, "sk-keep");
	assert.equal(auth.huggingface.type, "api_key");
	assert.equal(execSync(auth.huggingface.key.slice(1), { encoding: "utf8" }), "hf_SECRET\n");
	assert.equal(statSync(join(dir, "agent", "auth.json")).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(join(dir, "agent")).sort(), ["auth.json", "settings.json"]);
	assert.deepEqual(t.set, ["huggingface/moonshotai/Kimi-K2.6"]);
	assert.match(t.notes.at(-1), /no monthly Inference Providers credits/);
	assert.doesNotMatch(JSON.stringify([t.notes, t.asked]), /hf_SECRET|sk-keep/);
});

test("an existing Hugging Face credential is replaced only after a yes", async () => {
	writeFileSync(process.env.HF_TOKEN_PATH, "hf_x");
	for (const [replace, key] of [[false, "old"], [true, "!cat"]]) {
		agentFile("auth.json", JSON.stringify({ huggingface: { type: "api_key", key: "old" } }));
		const t = load({ answers: [choose("Hugging Face"), true, replace] });
		await t.run();
		assert.ok(read("auth.json").huggingface.key.startsWith(key));
	}
});

test("JSON that does not parse is left untouched and not quoted", async () => {
	writeFileSync(process.env.HF_TOKEN_PATH, "hf_x");
	for (const text of ['{"openai": {"key": "sk-SECRET"', "[1]"]) {
		agentFile("auth.json", text);
		const t = load({ answers: [choose("Hugging Face"), true] });
		await t.run();
		assert.equal(readFileSync(join(dir, "agent", "auth.json"), "utf8"), text);
		assert.ok(t.notes.some((x) => x.startsWith("Setup failed")));
		assert.doesNotMatch(t.notes.join(), /sk-SECRET/);
		assert.deepEqual(readdirSync(join(dir, "agent")), ["auth.json"]);
	}
});

test("updates go through a symlink and respect Pi's lock", async () => {
	const real = join(dir, "real.json");
	const link = join(dir, "link.json");
	writeFileSync(real, "{}");
	symlinkSync(real, link);
	mkdirSync(`${link}.lock`);
	const started = Date.now();
	setTimeout(() => rmSync(`${link}.lock`, { recursive: true }), 200);
	await setup.updateJson(link, (data) => (data.a = 1));
	assert.ok(Date.now() - started >= 180);
	assert.ok(lstatSync(link).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { a: 1 });
});

test("token path follows the Hugging Face variables", () => {
	assert.equal(setup.hfTokenPath({}, "/h"), "/h/.cache/huggingface/token");
	assert.equal(setup.hfTokenPath({ XDG_CACHE_HOME: "/c" }, "/h"), "/c/huggingface/token");
	assert.equal(setup.hfTokenPath({ HF_HOME: "hf" }, "/h"), join(process.cwd(), "hf/token"));
	assert.equal(setup.hfTokenPath({ HF_TOKEN_PATH: "./t" }, "/h"), join(process.cwd(), "t"));
	assert.equal(setup.hfTokenPath({ HF_HOME: "~/hf" }, "/h"), "/h/hf/token");
	assert.match(setup.catReference("/a"), /^!cat -- '/);
	assert.equal(setup.hfTokenPath({ HF_HOME: "/hf", XDG_CACHE_HOME: "/c" }, "/h"), "/hf/token");
	assert.equal(setup.hfTokenPath({ HF_TOKEN_PATH: "/t", HF_HOME: "/hf" }, "/h"), "/t");
});

test("probing keeps chat models, flags locked servers, ignores the rest", async () => {
	const ok = await server(models("llama3", "nomic-embed-text", "bad\u001b[2J"));
	const locked = await server("", 401);
	const html = await server("<html>");
	const empty = await server(models());
	const found = await setup.probeServers([ok, locked, html, empty, 1]);
	assert.deepEqual(found.map((s) => [s.port, s.models, !!s.locked]), [[ok, ["llama3"], false], [locked, [], true]]);
});

test("a local server is added to models.json beside what is there", async () => {
	const port = await server(models("a", "b"));
	setup.PORTS.splice(0, Infinity, port);
	agentFile("models.json", JSON.stringify({ providers: { [`local-${port}`]: { baseUrl: "http://elsewhere/v1" } }, extra: 1 }));
	const t = load({ answers: [choose("local model"), "b", "No, or not sure"] });
	await t.run();
	const config = read("models.json");
	assert.equal(config.extra, 1);
	assert.deepEqual(config.providers[`local-${port}`], { baseUrl: "http://elsewhere/v1" });
	assert.deepEqual(config.providers[`local-${port}-2`], {
		baseUrl: `http://localhost:${port}/v1`,
		api: "openai-completions",
		apiKey: "local",
		models: [{ id: "a" }, { id: "b", input: ["text"] }],
	});
	assert.deepEqual(t.set, [`local-${port}-2/b`]);
	assert.deepEqual(read("settings.json"), { defaultProvider: `local-${port}-2`, defaultModel: "b" });
});

test("a configured server keeps its settings and model entries", () => {
	const config = {
		providers: { mine: { baseUrl: "http://127.0.0.1:8000/v1/", apiKey: "$K", models: [{ id: "a", contextWindow: 5 }] } },
	};
	assert.equal(setup.addServer(config, { port: 8000, baseUrl: "http://localhost:8000/v1", models: ["a", "b"] }), "mine");
	assert.equal(config.providers.mine.apiKey, "$K");
	assert.deepEqual(config.providers.mine.models, [{ id: "a", contextWindow: 5 }, { id: "b" }]);
});

test("a message sent with no model says to run /setup and stays in the editor", async () => {
	const t = load();
	const send = (event, ctx = t.ctx) => t.handlers.input({ source: "interactive", text: "fix the bug", ...event }, ctx);
	assert.deepEqual(await send(), { action: "handled" });
	assert.equal(t.state.editor, "fix the bug");
	assert.match(t.notes.at(-1), /\/setup/);
	assert.equal(await send({ source: "rpc" }), undefined);
	assert.equal(await send({}, { ...t.ctx, mode: "print" }), undefined);
	assert.equal(await send({}, { ...t.ctx, model: { provider: "unknown", id: "unknown" }, modelRegistry: { ...t.ctx.modelRegistry, getAvailable: () => [{ provider: "openai", id: "m" }] } }), undefined);
});

const AWS = { provider: "amazon-bedrock", id: "claude" };
const HF = { provider: "huggingface", id: "kimi" };
const aws = { "amazon-bedrock": { source: "environment", label: "AWS access keys" }, huggingface: { source: "environment", label: "HF_TOKEN" } };
const yes = async (options) => (await new Promise((resolve) => setTimeout(resolve, 450)), choose("Use The")(options));
const ambient = (over) => load({ model: AWS, available: [AWS, HF], auth: aws, ...over });

test("the first message asks about a provider nobody chose, whoever sent it", async () => {
	for (const source of ["interactive", "extension", "rpc"]) {
		const t = ambient({ answers: ["Cancel"] });
		assert.deepEqual(await t.send({ source }), { action: "handled" });
		assert.match(t.asked[0].title, /The amazon-bedrock[^]*AWS access keys[^]*code/);
		assert.equal(t.state.editor, source === "interactive" ? "fix the bug" : "");
		assert.match(t.notes.at(-1), /Not sent/);
	}
});

test("a yes sends, saves the default and is not asked again", async () => {
	agentFile("settings.json", JSON.stringify({ theme: "x" }));
	const t = ambient({ answers: [yes] });
	assert.equal(await t.send(), undefined);
	assert.deepEqual(read("settings.json"), { theme: "x", defaultProvider: "amazon-bedrock", defaultModel: "claude" });
	assert.equal(await t.send(), undefined);
	assert.equal(t.asked.length, 1);
	globalThis[Symbol.for("oppi.chosenProviders")].clear();
	assert.equal(await ambient().send(), undefined, "the saved default counts in the next start");
});

test("an Enter pressed twice does not count as a yes", async () => {
	const t = ambient({ answers: [choose("Use The"), choose("Use The"), "Cancel"] });
	assert.deepEqual(await t.send(), { action: "handled" });
	assert.equal(t.asked.length, 3);
	assert.ok(!existsSync(join(dir, "agent", "settings.json")));
});

test("choosing another provider sends there; connecting a new one opens /setup with the text back", async () => {
	const t = ambient({ answers: ["Choose another provider", choose("huggingface")] });
	assert.equal(await t.send(), undefined);
	assert.deepEqual(t.set, ["huggingface/kimi"]);
	globalThis[Symbol.for("oppi.chosenProviders")].clear();
	const u = ambient({ answers: ["Choose another provider", choose("Connect something")] });
	rmSync(join(dir, "agent"), { recursive: true });
	assert.deepEqual(await u.send(), { action: "handled" });
	assert.equal(u.state.editor, "fix the bug");
	await tick();
	assert.match(u.asked.at(-1).title, /Connect a model/);
});

test("who counts as having chosen", async () => {
	const why = (over, argv = []) => setup.unchosenProvider(ambient(over).ctx, argv);
	assert.match(why(), /AWS access keys/);
	assert.equal(why({}, ["--model", "x"]), undefined);
	assert.ok(why({}, ["--model"]), "a flag without a value is not a choice");
	// a single key made for the provider is; cloud credentials are not
	assert.equal(why({ model: HF, available: [HF] }), undefined);
	assert.ok(why({ available: [AWS] }));
	assert.ok(why({ available: [AWS], auth: { "amazon-bedrock": { source: "environment", label: "AWS_PROFILE" } } }));
	assert.ok(why({ model: HF, available: [HF, AWS] }));
	// the repository's settings are not the user's
	mkdirSync(join(dir, ".pi"));
	writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ defaultProvider: "amazon-bedrock", defaultModel: "claude" }));
	assert.match(why(), /this folder/);
	// a saved default whose credential is gone, even with a single key left
	agentFile("settings.json", JSON.stringify({ defaultProvider: "anthropic", defaultModel: "c" }));
	assert.match(why({ model: HF, available: [HF] }), /anthropic, has no working/);
	agentFile("settings.json", JSON.stringify({ defaultProvider: "amazon-bedrock" }));
	assert.equal(why(), undefined);
});

test("a resumed session remembers its choice, but not from a file outside Pi's folder", () => {
	const entries = [{ type: "custom", customType: "oppi-provider", data: { provider: "amazon-bedrock" } }];
	const why = (over) => setup.unchosenProvider(ambient(over).ctx, []);
	assert.equal(why({ entries, file: join(dir, "agent", "sessions", "s.jsonl") }), undefined);
	assert.ok(why({ entries, file: join(dir, "s.jsonl") }));
	const old = [{ type: "message", message: { role: "assistant", provider: "anthropic" } }];
	assert.match(why({ model: HF, available: [HF], entries: old }), /anthropic before/);
});

test("/model and Ctrl+P are a choice, a restored model is not", async () => {
	const t = ambient({ answers: ["Cancel"] });
	t.handlers.model_select({ model: AWS, source: "restore" }, t.ctx);
	assert.deepEqual(await t.send(), { action: "handled" });
	t.handlers.model_select({ model: AWS, source: "set" }, t.ctx);
	assert.equal(await t.send(), undefined);
	assert.deepEqual(t.entries.map((e) => e.data), [{ provider: "amazon-bedrock" }]);
});

test("a check that throws blocks the message and gives the text back", async () => {
	for (const broken of ["getProviderAuthStatus", "getAvailable", "hasConfiguredAuth"]) {
		const t = ambient();
		t.ctx.modelRegistry[broken] = () => assert.fail("broken");
		if (broken === "getAvailable") t.ctx.modelRegistry.hasConfiguredAuth = () => true;
		assert.deepEqual(await t.send(), { action: "handled" }, broken);
		assert.equal(t.state.editor, "fix the bug");
	}
	const t = ambient();
	t.ctx.ui.select = t.ctx.ui.notify = t.ctx.ui.setEditorText = () => assert.fail("broken");
	assert.deepEqual(await t.send(), { action: "handled" });
});

test("a second message while the question is open is not sent", async () => {
	let answer;
	const t = ambient();
	t.ctx.ui.select = () => new Promise((resolve) => (answer = resolve));
	const first = t.send();
	await new Promise((resolve) => setTimeout(resolve, 450));
	assert.deepEqual(await t.send({ source: "extension", text: "from the phone" }), { action: "handled" });
	assert.match(t.notes.at(-1), /from the phone/);
	answer("Use The amazon-bedrock and remember it");
	assert.equal(await first, undefined);
});

test("turns started by extensions and summaries are gated too", async () => {
	const t = ambient();
	await t.handlers.before_agent_start({}, t.ctx);
	assert.equal(t.state.aborted, 1);
	assert.deepEqual(await t.handlers.session_before_compact({}, t.ctx), { cancel: true });
	const tree = (userWantsSummary) => t.handlers.session_before_tree({ preparation: { userWantsSummary } }, t.ctx);
	assert.deepEqual(await tree(true), { cancel: true });
	const asked = t.asked.length;
	assert.equal(await tree(false), undefined);
	assert.equal(t.asked.length, asked);
});

test("print and JSON runs get one line on stderr and are not blocked", async () => {
	const write = process.stderr.write;
	for (const [mode, over, lines] of [["print", {}, 1], ["json", {}, 1], ["rpc", {}, 0], ["print", { model: HF, available: [HF] }, 0]]) {
		const t = ambient({ mode, ...over });
		const out = [];
		process.stderr.write = (text) => (out.push(text), true);
		try {
			t.handlers.session_start({ reason: "startup" }, t.ctx);
		} finally {
			process.stderr.write = write;
		}
		assert.equal(out.length, lines, mode);
		if (lines) assert.match(out[0], /^oppi: using amazon-bedrock\/claude[^\n]*\n$/);
		assert.equal(await t.send(), undefined);
		assert.equal(await t.handlers.before_agent_start({}, t.ctx), undefined);
		assert.equal(t.asked.length + t.state.aborted, 0);
	}
});

test("hostile model ids are rejected, long and numerous ones limited", async () => {
	const bad = ["c1\u009b31m", "osc\u009d0;x\u009c", "rtl\u202egpj", "zero\u200bwidth", "line\u2028", "filler\u3164", "x".repeat(5000), "a\nb", " "];
	const [found] = await setup.probeServers([await server(models(...bad, "ok", "ok", "org/модель:7b"))]);
	assert.deepEqual(found.models, ["ok", "org/модель:7b"]);
	const [many] = await setup.probeServers([await server(models(...Array.from({ length: 5000 }, (_, i) => `m${i}`)))]);
	assert.equal(many.models.length, 500);
});

test("names from files are printed without control characters, and parse errors without the file's text", async () => {
	assert.equal(setup.oneLine("a\u009b31m\u202eb\nc"), "a 31m b c");
	assert.ok(setup.oneLine("x".repeat(1e6)).length <= 300);
	assert.equal(
		setup.configProblem(`Failed to parse models.json: Unexpected token '}', ..."y":"sk-SECRET",}" is not valid JSON (line 1 column 9)\n\nFile: /x`),
		"models.json is not valid JSON (line 1 column 9), so Pi ignores it",
	);
});

test("a long model list comes in pages", async () => {
	const ids = Array.from({ length: 30 }, (_, i) => `m${i}`);
	setup.PORTS.splice(0, Infinity, await server(models(...ids)));
	const sizes = [];
	const more = (options) => (sizes.push(options.length), options.at(-1));
	const t = load({ answers: [choose("local model"), more, more, (options) => (sizes.push(options.length), "m29"), "Yes"] });
	await t.run();
	assert.deepEqual(sizes, [14, 14, 8]);
	assert.ok(t.set[0].endsWith("/m29"));
	assert.deepEqual(Object.values(read("models.json").providers)[0].models.at(-1), { id: "m29", input: ["text", "image"] });
});

test("settings.json and models.json keep their mode, new files are private", async () => {
	for (const [mode, options, want] of [[0o640, { keepMode: true }, 0o640], [0o640, {}, 0o600], [undefined, { keepMode: true }, 0o600]]) {
		const file = join(dir, `m${want}${mode}${!!options.keepMode}.json`);
		if (mode) writeFileSync(file, "{}"), chmodSync(file, mode);
		await setup.updateJson(file, (data) => (data.a = 1), options);
		assert.equal(statSync(file).mode & 0o777, want);
	}
	agentFile("settings.json", "{}");
	chmodSync(join(dir, "agent", "settings.json"), 0o644);
	await ambient({ answers: [yes] }).send();
	assert.equal(statSync(join(dir, "agent", "settings.json")).mode & 0o777, 0o644);
});

test("a lock left behind by a crash is taken over, a fresh one is waited for and reported", async () => {
	const file = join(dir, "x.json");
	mkdirSync(`${file}.lock`);
	const old = new Date(Date.now() - 60_000);
	utimesSync(`${file}.lock`, old, old);
	await setup.updateJson(file, (data) => (data.a = 1));
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
	assert.ok(!existsSync(`${file}.lock`));
	mkdirSync(`${file}.lock`);
	await assert.rejects(setup.updateJson(file, (data) => (data.a = 2)), /locked by another process/);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
	assert.ok(existsSync(`${file}.lock`), "someone else's lock stays");
});

test("a server that wants a key is explained, an endless answer is cut off", async () => {
	setup.PORTS.splice(0, Infinity, await server("", 401));
	const t = load({ answers: [choose("local model")] });
	await t.run();
	assert.ok(t.notes.some((x) => /requires an API key[^]*models\.json/.test(x)));
	const huge = JSON.stringify(models("ok")) + " ".repeat(3 * 1024 * 1024);
	assert.deepEqual(await setup.probeServers([await server(huge)]), []);
});

/** The phone: answers each question with the next of `answers`, a word its option contains. */
const phoneWith = (answers, taken = []) => (dialog) => {
	const word = answers.shift();
	if (word) setTimeout(() => taken.push(dialog.resolve(dialog.options.find((o) => o.includes(word)) ?? word)), 5);
};
/** A terminal nobody is at: its menus close only through their signal. */
const nobodyThere = (t) => {
	t.menus = [];
	t.ctx.ui.select = (title, options, opts) =>
		new Promise((resolve) => {
			const menu = { title, options, closed: false };
			t.menus.push(menu);
			opts.signal.addEventListener("abort", () => ((menu.closed = true), resolve(undefined)));
		});
	return t;
};
const dialogs = (t) => t.events.filter(([name]) => name === "oppi:dialog").map(([, d]) => d);
const ends = (t) => t.events.filter(([name]) => name === "oppi:dialog_end").map(([, d]) => d.id);

test("the phone can answer the question, at once, and the terminal menu closes", async () => {
	const taken = [];
	const t = nobodyThere(ambient({ phone: phoneWith(["Use The"], taken) }));
	assert.equal(await t.send({ source: "extension" }), undefined);
	const [dialog] = dialogs(t);
	assert.deepEqual([dialog.kind, dialog.title, dialog.options[0]], ["select", "Send this to The amazon-bedrock?", "Cancel"]);
	assert.match(dialog.detail, /prompts and the code/);
	assert.doesNotMatch(dialog.title + dialog.detail, /fix the bug/, "the message itself is not part of the question");
	assert.deepEqual(taken, [true]);
	assert.equal(dialogs(t).length, 1, "a fast yes from the phone is not asked again");
	assert.deepEqual(ends(t), [dialog.id]);
	assert.ok(t.menus.every((m) => m.closed));
	assert.equal(dialog.resolve(dialog.options[1]), false, "answered already");
	assert.equal(read("settings.json").defaultProvider, "amazon-bedrock");
});

test("the phone can cancel, and cannot answer with something that was not offered", async () => {
	const taken = [];
	const t = nobodyThere(ambient());
	const sent = t.send({ source: "extension" });
	await tick();
	const [dialog] = dialogs(t);
	for (const value of ["yes", "", undefined, true, 1, ["Cancel"], null]) taken.push(dialog.resolve(value));
	assert.ok(taken.every((x) => x === false));
	dialog.options.push("smuggled");
	assert.equal(dialog.resolve("smuggled"), false, "changing the event does not add an option");
	assert.equal(dialog.resolve("Cancel"), true);
	assert.equal(dialog.resolve(dialog.options[1]), false, "the first answer counts");
	assert.deepEqual(await sent, { action: "handled" });
	assert.deepEqual(t.set, []);
});

test("an answer in the terminal closes the question on the phone", async () => {
	const t = ambient({ answers: ["Cancel"] });
	await t.send();
	const [dialog] = dialogs(t);
	assert.deepEqual(ends(t), [dialog.id]);
	assert.equal(dialog.resolve(dialog.options[1]), false);
	assert.deepEqual(t.set, []);
});

test("another provider and model can be chosen from the phone alone", async () => {
	const many = Array.from({ length: 20 }, (_, i) => ({ provider: "huggingface", id: `m${i}` }));
	const t = nobodyThere(ambient({ available: [AWS, ...many], phone: phoneWith(["Choose another", "huggingface", "… 8 more", "m19"]) }));
	assert.equal(await t.send({ source: "extension" }), undefined);
	assert.deepEqual(t.set, ["huggingface/m19"]);
	assert.deepEqual(dialogs(t).map((d) => d.title), ["Send this to The amazon-bedrock?", "Which provider?", "Which model?", "Which model?"]);
	assert.ok(dialogs(t).every((d) => d.options[0] === "Cancel"));
	assert.equal(new Set(ends(t)).size, 4);
	for (const stop of [["Choose another", "Cancel"], ["Choose another", "huggingface", "Cancel"]]) {
		globalThis[Symbol.for("oppi.chosenProviders")].clear();
		rmSync(join(dir, "agent"), { recursive: true, force: true });
		const u = nobodyThere(ambient({ available: [AWS, ...many], phone: phoneWith(stop) }));
		assert.deepEqual(await u.send({ source: "extension" }), { action: "handled" });
		assert.deepEqual(u.set, []);
	}
});

test("signing in cannot be done from the phone, which is told so", async () => {
	for (const [available, answers] of [[[AWS, HF], ["Choose another", "Connect something", "OK"]], [[AWS], ["Choose another", "OK"]]]) {
		const t = nobodyThere(ambient({ available, phone: phoneWith(answers) }));
		assert.deepEqual(await t.send({ source: "extension" }), { action: "handled" });
		const last = dialogs(t).at(-1);
		assert.equal(last.title, "Finish this at the computer");
		assert.match(last.detail, /\/setup in the terminal[^]*Nothing was sent/);
		await tick();
		assert.ok(!t.menus.some((m) => /Connect a model/.test(m.title)), "no menu is left open at the computer");
	}
});

test("Enter pressed again and again never approves anything", async () => {
	const first = (options) => options[0];
	const t = ambient({ answers: [first, first, first] });
	assert.deepEqual(await t.send(), { action: "handled" });
	const u = ambient({ answers: ["Choose another provider", first, first] });
	assert.deepEqual(await u.send(), { action: "handled" });
	assert.deepEqual([...t.set, ...u.set], []);
});

test("a question that breaks or outlives its session is a no", async () => {
	const broken = ambient({ phone: () => assert.fail("broken") });
	assert.deepEqual(await broken.send(), { action: "handled" });
	const t = nobodyThere(ambient());
	const sent = t.send({ source: "extension" });
	await tick();
	t.handlers.session_shutdown({ reason: "new" }, t.ctx);
	assert.deepEqual(await sent, { action: "handled" });
	assert.equal(dialogs(t)[0].resolve("Cancel"), false);
	assert.equal(ends(t).length, 1);
	assert.deepEqual(t.set, []);
});

test("credentials never reach the phone", async () => {
	process.env.HF_TOKEN = "hf_FAKESECRET";
	try {
		const t = nobodyThere(ambient({ phone: phoneWith(["Choose another", "Connect something", "OK"]) }));
		await t.send({ source: "extension" });
		assert.match(JSON.stringify(dialogs(t)), /\$HF_TOKEN/);
		assert.doesNotMatch(JSON.stringify(dialogs(t)), /FAKESECRET/);
	} finally {
		delete process.env.HF_TOKEN;
	}
});

test("whether a local model reads images is asked of the server, and of the user only if it does not say", async () => {
	const serve = async (routes) => {
		const seen = [];
		const s = createServer((req, res) => {
			let body = "";
			req.on("data", (d) => (body += d)).on("end", () => {
				seen.push(`${req.method} ${req.url} ${body}`);
				const answer = routes[req.url];
				res.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? { error: "no" }));
			});
		});
		await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
		after(() => s.close());
		return { port: s.address().port, seen };
	};
	for (const [routes, answers, input, note] of [
		[{ "/api/show": { capabilities: ["completion", "vision"] } }, [], ["text", "image"], /can read images/],
		[{ "/api/show": { capabilities: ["completion"] } }, [], ["text"], /Images are not sent/],
		[{ "/props": { modalities: { vision: true } } }, [], ["text", "image"], /can read images/],
		[{ "/props": { modalities: { vision: false } } }, [], ["text"], /Images are not sent/],
		[{ "/api/show": "nonsense", "/props": [] }, ["Yes"], ["text", "image"], /can read images/],
	]) {
		rmSync(join(dir, "agent"), { recursive: true, force: true });
		const { port, seen } = await serve({ "/v1/models": models("m"), ...routes });
		setup.PORTS.splice(0, Infinity, port);
		const t = load({ answers: [choose("local model"), ...answers] });
		await t.run();
		assert.deepEqual(Object.values(read("models.json").providers)[0].models, [{ id: "m", input }]);
		assert.match(t.notes.join("\n"), note);
		assert.equal(seen[1], 'POST /api/show {"model":"m"}');
	}
	// Esc at the question changes nothing; what the user wrote in the file stays
	rmSync(join(dir, "agent"), { recursive: true, force: true });
	const { port } = await serve({ "/v1/models": models("m") });
	setup.PORTS.splice(0, Infinity, port);
	await load({ answers: [choose("local model"), undefined] }).run();
	assert.ok(!existsSync(join(dir, "agent", "models.json")));
	const config = { providers: { mine: { baseUrl: "http://localhost:1/v1", models: [{ id: "m", input: ["text"] }] } } };
	setup.addServer(config, { port: 1, baseUrl: "http://localhost:1/v1", models: ["m"] }, { model: "m", images: true });
	assert.deepEqual(config.providers.mine.models, [{ id: "m", input: ["text"] }]);
});
