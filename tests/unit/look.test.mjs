// node --test tests/unit/look.test.mjs   (Node >= 22.18; dependencies are taken from lock/node_modules)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
const look = await import("../../extension/look.ts");

// never the settings of whoever runs the tests
const home = mkdtempSync(join(tmpdir(), "look-home-"));
let agent;
let n = 0;
beforeEach(() => {
	agent = join(home, String(n++));
	mkdirSync(agent);
	process.env.PI_CODING_AGENT_DIR = agent;
});
after(() => rmSync(home, { recursive: true, force: true }));

const plain = { fg: (_c, t) => t, bold: (t) => t };

const transformers = [];
function load() {
	const handlers = {};
	const commands = {};
	look.default({
		on: (name, handler) => (handlers[name] = handler),
		registerMarkdownTransformer: (t) => (transformers.push(t)),
		registerCommand: (name, command) => (commands[name] = command),
		getCommands: () => Object.keys(commands).map((name) => ({ name, source: "extension" })),
	});
	return { handlers, commands };
}

test("nothing happens outside the TUI", () => {
	const { handlers, commands } = load();
	const ctx = { mode: "print", ui: new Proxy({}, { get: () => assert.fail("ui used") }) };
	handlers.session_start({}, ctx);
	handlers.agent_start({}, ctx);
	const message = { role: "assistant", stopReason: "error", errorMessage: "401 bad key" };
	assert.equal(handlers.message_end({ message }, ctx), undefined);
	assert.deepEqual(Object.keys(commands), []);
});

test("header says how to connect when there is no model, using a command that exists", () => {
	const show = (commands, model) => look.headerLines({ model, cwd: "/home/u/p", home: "/home/u", commands: new Set(commands), day: 0 }, 200, plain).join("\n");
	assert.match(show(["setup"], undefined), /type \/setup/);
	assert.match(show([], { id: "unknown" }), /type \/login/);
	assert.match(show([], { id: "m1", provider: "p" }), /m1 \(p\)[\s\S]*~\/p/);
	assert.doesNotMatch(look.tips(new Set()).join(), /init|rewind|Ctrl\+Alt/);
});

test("/help lists Pi's built-ins and the session's commands", () => {
	const source = readFileSync(new URL("../../lock/node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js", import.meta.url), "utf8");
	const real = [...source.matchAll(/\{ name: "([\w-]+)"/g)].map((m) => m[1]).sort();
	assert.deepEqual(look.BUILTINS.map((b) => b[0]).sort(), real);
	const text = look.helpText([{ name: "commit", description: "Commit", source: "prompt" }]);
	assert.match(text, /\/model/);
	assert.match(text, /Prompts\n {2}\/commit/);
});

test("errors get a next step and keep Pi's verdict and the original text", async () => {
	const { isContextOverflow, isRetryableAssistantError } = await import("../../lock/node_modules/@earendil-works/pi-ai/dist/index.js");
	const model = { baseUrl: "http://user:secret@localhost:5000/v1?key=abc", contextWindow: 1000 };
	const cases = [
		['401: {"message":"bad key"}', /\/login/],
		["404 status code (no body)", /\/model/],
		["Connection error.", /localhost:5000\/v1.*base URL/],
		["prompt is too long: 5000 tokens > 1000 maximum", /\/new/],
		['401: {"error":"insufficient_quota billing"}', /\/login/],
	];
	for (const [errorMessage, hint] of cases) {
		const message = { role: "assistant", stopReason: "error", errorMessage };
		const out = look.explainError(message, model, "~/.pi/agent/models.json");
		assert.ok(out.startsWith(errorMessage), out);
		assert.match(out, hint);
		assert.doesNotMatch(out, /secret|key=abc/);
		const next = { ...message, errorMessage: out };
		assert.equal(isRetryableAssistantError(next), isRetryableAssistantError(message), out);
		assert.equal(isContextOverflow(next, 1000), isContextOverflow(message, 1000), out);
		assert.equal(look.explainError(next, model, "m"), undefined);
	}
	assert.equal(look.explainError({ role: "assistant", stopReason: "error", errorMessage: "429 slow down" }, model, "m"), undefined);
	assert.equal(look.explainError({ role: "assistant", stopReason: "aborted", errorMessage: "401" }, model, "m"), undefined);
});

test("HTML error pages are reduced to their title", () => {
	const errorMessage = "502: <!DOCTYPE html><html><head><title>Bad gateway</title></head><body>" + "x".repeat(500) + "</body></html>";
	const out = look.explainError({ role: "assistant", stopReason: "error", errorMessage }, {}, "m");
	assert.equal(out, "502: (the server sent a web page instead of an API reply: Bad gateway)");
});

const probe = (over = {}) => ({
	env: { LANG: "en_US.UTF-8" },
	platform: "linux",
	nodeVersion: "22.19.0",
	piVersion: "1.2.0",
	osRelease: 'ID=ubuntu\nID_LIKE=debian\n',
	model: { id: "m", provider: "p" },
	hasAuth: true,
	loginCommand: "/login",
	agentBin: "/nonexistent",
	disks: ["/w"],
	which: () => true,
	run: async () => "on\n",
	freeBytes: () => 5e9,
	...over,
});

test("doctor is quiet on a healthy system", async () => {
	assert.match(look.doctorText(await look.diagnose(probe())), /everything looks good/);
});

test("doctor prints a fix for each problem", async () => {
	const text = look.doctorText(
		await look.diagnose(
			probe({
				env: { LC_ALL: "C", WAYLAND_DISPLAY: "w", TMUX: "t" },
				nodeVersion: "20.1.0",
				hasAuth: false,
				which: () => false,
				run: async (_c, args) => (args.at(-1) === "extended-keys" ? "off\n" : "external\n"),
				freeBytes: () => 1000,
			}),
		),
	);
	for (const fix of ["nvm install 22", "/login", "sudo apt install git", "sudo apt install ripgrep", "sudo apt install fd-find", "sudo apt install wl-clipboard", "set -g extended-keys on", "set -g set-clipboard on", "unset LC_ALL", "df -h /w"])
		assert.ok(text.includes(fix), `${fix}\n${text}`);
});

test("install commands follow the distribution", () => {
	assert.equal(look.installCommand("ID=arch", "linux", "fd"), "sudo pacman -S fd");
	assert.equal(look.installCommand('ID="fedora"', "linux", "rg"), "sudo dnf install ripgrep");
	assert.equal(look.installCommand("", "linux", "xclip"), "install xclip with your package manager");
});

test("after quitting, the hint is an oppi command that reopens this conversation", () => {
	const d = mkdtempSync(join(tmpdir(), "look-resume-"));
	const file = join(d, "mine.jsonl");
	writeFileSync(file, "");
	const session = { isPersisted: () => true, getSessionFile: () => file, getSessionId: () => "abc", getSessionDir: () => d, getCwd: () => "/p q", usesDefaultSessionDir: () => true };
	assert.equal(look.resumeHint(session, "/p q"), "oppi --continue");
	assert.equal(look.resumeHint(session, "/elsewhere"), "cd '/p q' && oppi --continue");
	assert.equal(look.resumeHint({ ...session, usesDefaultSessionDir: () => false }, "/p q"), `oppi --session-dir ${d} --session abc`);
	writeFileSync(join(d, "newer.jsonl"), "");
	utimesSync(join(d, "newer.jsonl"), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
	assert.equal(look.resumeHint(session, "/p q"), "oppi --session abc");
	assert.equal(look.resumeHint({ ...session, isPersisted: () => false }, "/p q"), undefined);
	assert.equal(look.resumeHint({ ...session, getSessionFile: () => join(d, "none") }, "/p q"), undefined);
	rmSync(d, { recursive: true, force: true });
});

test("the header names the provider, where its key comes from, and an unchosen one", () => {
	const show = (provider, commands = ["setup"]) =>
		look.headerLines({ model: { id: "m", provider: "p" }, cwd: "/w", commands: new Set(commands), day: 0, provider }, 200, plain).join("\n");
	assert.match(show({ name: "Anthropic", source: "$ANTHROPIC_API_KEY" }), /Sends to Anthropic, using \$ANTHROPIC_API_KEY/);
	assert.match(show({ name: "Bedrock", source: "x", unchosen: "y" }), /Bedrock, which you have not chosen; oppi asks/);
	assert.doesNotMatch(show({ name: "Bedrock", source: "x", unchosen: "y" }, []), /oppi asks/);
});

test("tips and keys appear only when what they name exists", () => {
	for (const name of ["remote", "push", "add-dir"]) {
		assert.ok(look.tips(new Set([name])).some((t) => t.startsWith(`/${name} `)));
		assert.ok(!look.tips(new Set()).some((t) => t.startsWith(`/${name} `)));
	}
	const keys = (on) => look.keyRows(on).map((r) => r[0]);
	for (const key of ["Ctrl+C", "Esc", "Esc Esc", "Shift+Tab", "Ctrl+O", "Alt+Up", "@"]) assert.ok(keys(false).includes(key), key);
	assert.ok(!keys(false).includes("Ctrl+R") && !keys(false).includes("?"));
	assert.ok(keys(true).includes("Ctrl+R") && keys(true).includes("?"));
	const text = look.helpText([{ name: "evil\u009b2J", description: "a\u202eb", source: "skill" }]);
	assert.ok(text.indexOf("Keys") < text.indexOf("Built in"));
	assert.doesNotMatch(text, /[\x80-\x9f\u202e]/);
	assert.match(text, /\(auto\)[^]*not the permission mode/);
});

test("/help scrolls inside the terminal and closes", async () => {
	const { visibleWidth } = await import("../../lock/node_modules/@earendil-works/pi-tui/dist/index.js");
	let closed = 0;
	const text = Array.from({ length: 100 }, (_, i) => `  line ${i} ${"w".repeat(60)}`).join("\n");
	const pager = new look.Pager(text, plain, () => 20, () => closed++);
	for (const width of [80, 30, 5, 1]) for (const line of pager.render(width)) assert.ok(visibleWidth(line) <= width);
	assert.equal(pager.render(80).length, 20);
	const shows = (what) => assert.ok(pager.render(80).join("\n").includes(what), what);
	shows("line 0 ");
	pager.handleInput("\x1b[A");
	shows("line 0 ");
	pager.handleInput("\x1b[B");
	assert.ok(!pager.render(80).join("\n").includes("line 0 "));
	pager.handleInput("\x1b[6~");
	shows("line 18 ");
	pager.handleInput("\x1b[F");
	shows("line 99 ");
	pager.handleInput("\x1b");
	assert.equal(closed, 1);
});

test("a hostile error page is handled in linear time", () => {
	for (const page of ["<title".repeat(200_000), "<title>".repeat(200_000), "<html ".repeat(200_000)]) {
		const started = Date.now();
		look.explainError({ role: "assistant", stopReason: "error", errorMessage: `500 <html>${page}` }, {}, "m");
		assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
	}
});

test("control characters in server errors do not reach the terminal", () => {
	const out = look.explainError({ role: "assistant", stopReason: "error", errorMessage: "400 bad\x1b]0;x\x07 \u009b2J\u202e\nnext" }, {}, "m");
	assert.equal(out, "400 bad]0;x 2J\nnext");
});

test("doctor: credential source, unchosen provider, broken models.json, tmux clipboard", async () => {
	const doctor = async (over) => look.doctorText(await look.diagnose(probe(over)));
	assert.match(await doctor({ provider: { name: "P", source: "$P_KEY" } }), /everything looks good[^]*credentials from \$P_KEY/);
	assert.match(await doctor({ loginCommand: "/setup", provider: { name: "Bedrock", source: "x", unchosen: "because" } }), /✗ You have not chosen Bedrock: because\n.*\/setup/);
	assert.match(await doctor({ modelsProblem: "models.json is not valid JSON", modelsFile: "/a b/models.json" }), /✗ models.json is not valid[^]*'\/a b\/models.json'/);
	const tmux = (env, which = () => true) => doctor({ env: { LANG: "C.UTF-8", TMUX: "t", ...env }, which, run: async (_c, args) => (args.at(-1) === "set-clipboard" ? "external\n" : "on\n") });
	assert.match(await tmux({ DISPLAY: ":0" }), /everything looks good/);
	assert.match(await tmux({ DISPLAY: ":0", SSH_CONNECTION: "x" }), /✗ tmux set-clipboard/);
	assert.match(await tmux({}), /✗ tmux set-clipboard/);
	assert.match(await tmux({ DISPLAY: ":0" }, (name) => !/xclip|xsel/.test(name)), /✗ tmux set-clipboard/);
});

test("paths with control characters are printed as escapes the shell turns back", () => {
	for (const path of ["/a\x1b[2J9", "/it's\n\u202ex", "/\\n\u009b"]) {
		const quoted = look.shellQuote(path);
		assert.doesNotMatch(quoted, /[^\x20-\x7e]/);
		assert.equal(execFileSync("bash", ["-c", `printf %s ${quoted}`], { encoding: "utf8" }), path);
	}
});

test("the startup list is hidden only when the user has not set quietStartup", () => {
	const make = (global, project = {}) => ({ prototype: { getQuietStartup: () => ({ ...global, ...project }).quietStartup ?? false, getGlobalSettings: () => global, getProjectSettings: () => project } });
	for (const [global, project, want] of [[{}, {}, "header"], [{ quietStartup: false }, {}, false], [{}, { quietStartup: false }, false], [{ quietStartup: true }, {}, true]]) {
		const manager = make(global, project);
		look.quietByDefault(manager);
		const once = manager.prototype.getQuietStartup;
		look.quietByDefault(manager);
		assert.equal(manager.prototype.getQuietStartup, once);
		assert.equal(manager.prototype.getQuietStartup(), want);
	}
});

test("backgrounds stay distinct in 256-colour terminals", async () => {
	const { backgroundAnsi, parseColor } = await import("../../lock/node_modules/@earendil-works/pi-tui/dist/colors.js");
	const { vars, colors } = JSON.parse(readFileSync(new URL("../../extension/theme/oppi.json", import.meta.url), "utf8"));
	const seen = ["userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"].map((k) => backgroundAnsi(parseColor(vars[colors[k]] ?? colors[k]), "256color"));
	assert.equal(new Set(seen).size, seen.length, seen.map((s) => s.slice(1)).join(" "));
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A session in the TUI. `ui` collects the calls by name. */
function session({ appearance = "dark", model = { id: "m", provider: "p", baseUrl: "http://localhost:1/v1" } } = {}) {
	const ui = {};
	const ctx = {
		mode: "tui",
		cwd: agent,
		model,
		isProjectTrusted: () => true,
		sessionManager: { getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			getAvailable: () => [model],
			getError: () => undefined,
			getProviderDisplayName: () => "Provider P",
			getProviderAuthStatus: () => ({ configured: true, source: "environment", label: "P_KEY" }),
		},
		ui: new Proxy(
			{ theme: { ...plain, appearance }, getTheme: (name) => ({ name }) },
			{ get: (own, name) => own[name] ?? ((...args) => void (ui[name] ??= []).push(args)) },
		),
	};
	const loaded = load();
	loaded.handlers.session_start({ reason: "startup" }, ctx);
	return { ...loaded, ctx, ui };
}

test("/doctor and /help show their text", async () => {
	const { commands, ctx, ui } = session();
	await commands.doctor.handler("", ctx);
	assert.equal(ui.notify.length, 1);
	assert.match(ui.notify[0][0], /^oppi doctor: [^]*Node[^]*Model p\/m, credentials from \$P_KEY/);
	await commands.help.handler("", ctx);
	const [factory, options] = ui.custom[0];
	assert.equal(options.overlay, true);
	assert.match(factory({ terminal: { rows: 40 } }, plain, {}, () => {}).render(100).join("\n"), /Keys[^]*Ctrl\+C/);
});

test("in the TUI a failed request gets its next step, other messages are left alone", () => {
	const { handlers, ctx } = session();
	const message = { role: "assistant", stopReason: "error", errorMessage: "401 bad key", content: [] };
	const changed = handlers.message_end({ message }, ctx);
	assert.match(changed.message.errorMessage, /^401 bad key\n→ .*\/login/);
	assert.deepEqual({ ...changed.message, errorMessage: message.errorMessage }, message);
	assert.equal(handlers.message_end({ message: { role: "assistant", stopReason: "stop", content: [] } }, ctx), undefined);
});

test("the oppi theme is applied only without a theme of the user's own, and only on dark terminals", async () => {
	for (const [settings, appearance, applied] of [[{}, "dark", 1], [{ theme: "dark" }, "dark", 0], [{ theme: "mine" }, "dark", 0], [{}, "light", 0]]) {
		writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
		const { handlers, ctx, ui } = session({ appearance });
		assert.equal(handlers.resources_discover({}, ctx).themePaths.length, 1);
		await wait(250);
		assert.equal(ui.setTheme?.length ?? 0, applied, JSON.stringify([settings, appearance]));
		// an instance: a name would be saved to the user's settings
		if (applied) assert.deepEqual(ui.setTheme[0], [{ name: "oppi" }]);
	}
});

test("the header is left out when the user asked for a quiet startup", () => {
	assert.equal(session().ui.setHeader.length, 1);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ quietStartup: true }));
	assert.equal(session().ui.setHeader, undefined);
});

test("the spinner names the running tool and goes back to thinking", () => {
	const { handlers, ctx, ui } = session();
	const now = () => ui.setWorkingMessage.at(-1)[0];
	handlers.agent_start({}, ctx);
	assert.match(now(), /^Thinking/);
	handlers.tool_execution_start({ toolCallId: "1", toolName: "bash" }, ctx);
	assert.match(now(), /^Running a command/);
	handlers.tool_execution_end({ toolCallId: "1" }, ctx);
	assert.match(now(), /^Thinking/);
});

test("doctor reports a Pi version other than the pinned one", async () => {
	const text = look.doctorText(await look.diagnose(probe({ pinnedPi: "1.1.0" })));
	assert.match(text, /✗ Pi 1\.2\.0, but oppi is tested with 1\.1\.0\n.*npm ci/);
});

test("secondary text is readable on every background", async () => {
	const { colorToRgb, parseColor } = await import("../../lock/node_modules/@earendil-works/pi-tui/dist/colors.js");
	const { vars, colors } = JSON.parse(readFileSync(new URL("../../extension/theme/oppi.json", import.meta.url), "utf8"));
	const luminance = (key) => {
		const { r, g, b } = colorToRgb(parseColor(vars[colors[key]] ?? colors[key]));
		const [x, y, z] = [r, g, b].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
		return 0.2126 * x + 0.7152 * y + 0.0722 * z;
	};
	for (const text of ["dim", "muted", "toolOutput", "text"])
		for (const back of ["selectedBg", "userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"]) {
			const ratio = (luminance(text) + 0.05) / (luminance(back) + 0.05);
			assert.ok(ratio >= 4.5, `${text} on ${back}: ${ratio.toFixed(2)}`);
		}
	assert.ok(luminance("dim") < luminance("muted") && luminance("muted") < luminance("text"));
});

test("drawable: control characters go, text stays", () => {
	const same = "plain\n\ttext é עברית [31m";
	assert.equal(look.drawable(same), same);
	assert.equal(look.drawable("a\x1b]0;T\x07 \x1b[31mRED\x1b[0m \x1b]52;c;QQ\x07 \x1b[2J\x1b[H\u009b31mC1\r\u202eok"), "a]0;T RED ]52;c;QQ [2J[HC1ok");
	assert.equal(look.drawable("\x1b[36mbox\x1b[39m \x1b[8mhidden", new Set(["\x1b[36m", "\x1b[39m"])), "\x1b[36mbox\x1b[39m hidden");
	for (const text of ["\x1b[".repeat(200_000), `\x1b[${"1;".repeat(200_000)}`]) assert.doesNotMatch(look.drawable(text), /\x1b/);
});

test("shallow: deep nesting is flattened, normal text and code are left alone", () => {
	const normal = "> quote\n>> two\n- a\n  - b\n    1. c\n\n**bold** _it_\n\n```\n" + "> ".repeat(60) + "x\n```\n---";
	assert.equal(look.shallow(normal), normal);
	assert.equal(look.shallow(`${"> ".repeat(2000)}x`), `${"> ".repeat(24)} x`.replace("  x", " x"));
	for (const marker of [">", "- ", "1. ", "> - "]) assert.ok(look.shallow(`${marker.repeat(2000)}x`).length < 100, marker);
	assert.ok(look.shallow("*a _b ".repeat(400)).startsWith(String.raw`\*a \_b `));
	const started = process.cpuUsage().user;
	look.shallow(`${" ".repeat(200_000)}x\n${"`".repeat(200_000)}\n${"~".repeat(200_000)}`);
	assert.ok(process.cpuUsage().user - started < 1e6);
});

test("no Markdown can crash or stall Pi's component, with or without the hook", async () => {
	const { Markdown } = await import(new URL("../../lock/node_modules/@earendil-works/pi-tui/dist/index.js", import.meta.url).href);
	const original = Markdown.prototype.render;
	try {
		look.safeMarkdown(() => undefined, Markdown);
		look.safeMarkdown(() => undefined, Markdown); // as after /reload
		const theme = new Proxy({}, { get: (_t, key) => (key === "highlightCode" ? undefined : (text) => text) });
		const draw = (text, options) => new Markdown(text, 0, 0, theme, undefined, options).render(80).join("\n");
		const n = 3000;
		const started = process.cpuUsage().user;
		for (const text of ["> ".repeat(n) + "x", ">".repeat(n) + "x", "- ".repeat(n) + "x", "1. ".repeat(n) + "x", "> - ".repeat(n) + "x", `$${"\\frac{".repeat(n)}x${"}{y}".repeat(n)}$`, Array.from({ length: 1000 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n"), "*a **b ".repeat(n)])
			for (const options of [undefined, { transform: (t) => t }]) assert.match(draw(text, options), /x|a/);
		assert.ok(process.cpuUsage().user - started < 20e6, `${(process.cpuUsage().user - started) / 1e6} s`);
		assert.doesNotMatch(draw("a\x1b]52;c;QQ\x07b"), /\x1b\]52/);
	} finally {
		Markdown.prototype.render = original;
	}
});

test("plain text from tools and servers cannot steer the terminal; colours and links stay", async () => {
	const { Text } = await import(new URL("../../lock/node_modules/@earendil-works/pi-tui/dist/index.js", import.meta.url).href);
	const original = Text.prototype.render;
	try {
		look.safeText(Text);
		look.safeText(Text); // as after /reload
		const draw = (text) => new Text(text, 0, 0).render(80).map((l) => l.trimEnd()).join("\n");
		const evil = ["\x1b]0;PWN\x07", "\x1b]52;c;QQ==\x1b\\", "\x1b[2J", "\x1b[1;1H", "\x9b2J", "\x9d0;PWN\x9c", "\x1bP+q\x1b\\", "\x1bc", "\r", "\b"];
		for (const code of evil) assert.equal(draw(`a${code}b`), "ab", JSON.stringify(code));
		const own = "\x1b[1m\x1b[38;2;1;2;3mtitle\x1b[39m\x1b[22m \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\";
		assert.equal(look.plainText(own), own);
		assert.equal(draw("two\nlines"), "two\nlines");
		const started = process.cpuUsage().user;
		for (const long of ["\x1b]".repeat(200_000), "\x1b[".repeat(200_000), "\x9d".repeat(200_000), `\x1b]${"a".repeat(500_000)}`]) look.plainText(long);
		assert.ok(process.cpuUsage().user - started < 3e6);
	} finally {
		Text.prototype.render = original;
	}
});
