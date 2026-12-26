/**
 * oppi look: welcome header, /help, /doctor, a friendlier spinner and next steps under API errors.
 *
 * TUI only: print, JSON and RPC runs behave exactly as without this extension. Nothing is written to
 * the user's settings; the oppi theme and the short startup are applied for the session only, and only
 * when the user has not set them (the theme also needs a dark terminal). Pi's footer and editor are
 * left alone.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { getAgentDir, keyText, SettingsManager, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { choices, configProblem, credentialSource, oneLine, unchosenProvider } from "./setup.ts";

const here = dirname(fileURLToPath(import.meta.url));

const hasModel = (model: any) => !!model && model.id !== "unknown";

// ---------------------------------------------------------------------------------------------
// Welcome header
// ---------------------------------------------------------------------------------------------

type Paint = { fg(color: any, text: string): string; bold(text: string): string };

export interface Welcome {
	model: any;
	cwd: string;
	home?: string;
	commands: Set<string>;
	day: number;
	provider?: Provider;
}

/** Where prompts go, and why. */
export interface Provider {
	name: string;
	/** Where the credential comes from, never the credential. */
	source: string;
	/** Set when nobody chose this provider (see setup.ts). */
	unchosen?: string;
}

function providerOf(ctx: ExtensionContext): Provider | undefined {
	if (!hasModel(ctx.model)) return undefined;
	const id = ctx.model!.provider;
	return { name: oneLine(ctx.modelRegistry.getProviderDisplayName(id), 60), source: credentialSource(ctx, id), unchosen: unchosenProvider(ctx) };
}

/** Only tips whose command exists in this session are offered. */
export function tips(commands: Set<string>): string[] {
	return [
		commands.has("init") && "/init writes AGENTS.md so oppi remembers how your project works",
		commands.has("rewind") && "/rewind restores files and conversation to before an earlier prompt",
		commands.has("permissions") && `${commands.has("clear") ? "Shift+Tab" : "Ctrl+Alt+P"} cycles permission modes`,
		commands.has("plan") && "/plan looks around read-only until you approve a plan",
		commands.has("doctor") && "/doctor checks your setup and prints the fix for each problem",
		commands.has("remote") && "/remote lets you follow and steer this session from your phone",
		commands.has("push") && "/push sends an alert to your phone when oppi finishes or needs you",
		commands.has("add-dir") && "/add-dir lets @ complete files from another folder",
		"Type @ and part of a file name to mention a file",
		"/resume continues an earlier conversation",
	].filter((t): t is string => !!t);
}

export function headerLines({ model, cwd, home, commands, day, provider }: Welcome, width: number, theme: Paint): string[] {
	const path = home && (cwd === home || cwd.startsWith(home + "/")) ? "~" + cwd.slice(home.length) : cwd;
	const who = hasModel(model)
		? theme.fg("muted", `  Model  ${oneLine(model.id)}${model.provider ? ` (${oneLine(model.provider)})` : ""}`)
		: theme.fg("warning", `  No model yet: type ${commands.has("setup") ? "/setup" : "/login"} to connect one`);
	const all = tips(commands);
	return [
		"",
		theme.fg("accent", theme.bold("✻ Welcome to oppi")),
		who,
		...(provider && hasModel(model)
			? provider.unchosen
				? [theme.fg("warning", `  Sends to ${provider.name}, which you have not chosen${commands.has("setup") ? "; oppi asks before the first message" : ""}`)]
				: [theme.fg("muted", `  Sends to ${provider.name}, using ${provider.source}`)]
			: []),
		theme.fg("muted", `  Folder ${oneLine(path)}`),
		"",
		theme.fg("muted", '  Ask in plain language, e.g. "explain this project"'),
		theme.fg("muted", "  /help commands · @ mentions a file · ! runs a shell command · Esc stops"),
		theme.fg("muted", `  Tip: ${all[day % all.length]}`),
		"",
	].map((line) => truncateToWidth(line, width));
}

// ---------------------------------------------------------------------------------------------
// /help
// ---------------------------------------------------------------------------------------------

/** Pi's built-in commands, which pi.getCommands() does not include (the unit test compares this list). */
export const BUILTINS: [string, string][] = [
	["model", "Choose the model"],
	["login", "Sign in to a provider or add an API key"],
	["logout", "Remove a provider's credentials"],
	["new", "Start a new conversation"],
	["resume", "Continue an earlier conversation"],
	["compact", "Summarize the conversation to free up context"],
	["thinking", "Set how long the model thinks"],
	["settings", "Open the settings menu"],
	["copy", "Copy the last answer to the clipboard"],
	["export", "Save the conversation as HTML or JSONL"],
	["import", "Resume a conversation from a JSONL file"],
	["share", "Share the conversation as a secret GitHub gist"],
	["name", "Name this conversation"],
	["session", "Show conversation info and token use"],
	["tree", "Jump to another point in the conversation"],
	["fork", "Branch off from an earlier message"],
	["clone", "Duplicate the conversation here"],
	["scoped-models", "Pick the models Ctrl+P cycles through"],
	["trust", "Remember whether this folder is trusted"],
	["reload", "Reload extensions, prompts, skills, themes and context files"],
	["hotkeys", "List Pi's own keyboard shortcuts"],
	["changelog", "Show what changed in Pi"],
	["bug", "Report a bug to the Pi developers"],
	["quit", "Exit"],
];

/** Key, what it does. Named actions show the user's own binding. `keys` says that keys.ts is loaded. */
export function keyRows(keys: boolean, key: (action: any, fallback: string) => string = (_action, fallback) => fallback): [string, string][] {
	return [
		["Enter", "Send; while oppi works, the message steers it"],
		[key("tui.input.newLine", "Shift+Enter"), "New line"],
		[key("app.interrupt", "Esc"), "Stop what oppi is doing"],
		["Esc Esc", keys ? "Clear the input box, or go back to an earlier prompt when it is empty" : "With an empty input box: go back to an earlier message"],
		[key("app.clear", "Ctrl+C"), keys ? "Stop, or clear the input box; twice quits" : "Clear the input box; twice quits"],
		["Shift+Tab", keys ? "Switch the permission mode" : "Change how long the model thinks"],
		[key("app.tools.expand", "Ctrl+O"), "Show or hide full tool output"],
		...(keys ? ([["Ctrl+R", "Search earlier prompts"]] as [string, string][]) : []),
		[key("app.message.dequeue", "Alt+Up"), "Edit messages that are still waiting"],
		...(keys ? ([["?", "Short list of keys, when the input box is empty"]] as [string, string][]) : []),
		["@", "Mention a file"],
		["!", "Run a shell command; !! keeps its output from the model"],
	];
}

export function helpText(commands: { name: string; description?: string; source?: string }[], keys: [string, string][] = keyRows(false)): string {
	const row = (name: string, description?: string) => `  ${name.padEnd(15)} ${oneLine(description, 90)}`.trimEnd();
	const section = (title: string, source: string) => {
		const found = commands.filter((c) => c.source === source).sort((a, b) => a.name.localeCompare(b.name));
		return found.length ? ["", title, ...found.map((c) => row(`/${oneLine(c.name, 60)}`, c.description))] : [];
	};
	return [
		'Ask in plain language, e.g. "fix the failing test".',
		"",
		"Keys",
		...keys.map(([key, description]) => row(key, description)),
		"",
		"Built in",
		...BUILTINS.map(([name, description]) => row(`/${name}`, description)),
		...section("oppi and extensions", "extension"),
		...section("Prompts", "prompt"),
		...section("Skills", "skill"),
		"",
		"Footer",
		'  "(auto)" after the context size means that Pi compacts long conversations by itself.',
		"  It is not the permission mode.",
	].join("\n");
}

/** Scrollable text in a box, `rows` lines high at most. */
export class Pager {
	private top = 0;
	private page = 1;
	private end = 0;

	private text: string;
	private theme: Paint;
	private rows: () => number;
	private done: () => void;

	constructor(text: string, theme: Paint, rows: () => number, done: () => void) {
		this.text = text;
		this.theme = theme;
		this.rows = rows;
		this.done = done;
	}

	invalidate() {}

	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const lines = this.text.split("\n").flatMap((line) => (line ? wrapTextWithAnsi(line, inner) : [""]));
		this.page = Math.max(1, Math.min(lines.length, this.rows() - 3));
		this.end = lines.length - this.page;
		this.top = Math.min(this.top, this.end);
		const line = (text: string) => `${this.theme.fg("border", "│")} ${truncateToWidth(text, inner, "…", true)} ${this.theme.fg("border", "│")}`;
		const rule = (left: string, right: string) => this.theme.fg("border", left + "─".repeat(Math.max(0, width - 2)) + right);
		const place = this.end ? `${this.top + 1}-${this.top + this.page} of ${lines.length} · ↑↓ PgUp PgDn scroll · ` : "";
		return [
			rule("╭", "╮"),
			...lines.slice(this.top, this.top + this.page).map((l) => line(/^\S/.test(l) ? this.theme.bold(l) : l)),
			line(this.theme.fg("dim", `${place}Esc closes`)),
			rule("╰", "╯"),
		].map((l) => truncateToWidth(l, width, ""));
	}

	handleInput(data: string) {
		const is = (...keys: any[]) => keys.some((key) => matchesKey(data, key));
		if (is("escape", "enter", "ctrl+c", "ctrl+d", "q", "?")) return this.done();
		if (is("up", "k")) this.top--;
		else if (is("down", "j")) this.top++;
		else if (is("pageUp", "b")) this.top -= this.page;
		else if (is("pageDown", "space")) this.top += this.page;
		else if (is("home", "g")) this.top = 0;
		else if (is("end", "shift+g")) this.top = this.end;
		this.top = Math.max(0, Math.min(this.top, this.end));
	}
}

let helpOpen = false;
/** Open /help over the conversation. Also for extensions that bind it to a key. */
export async function showHelp(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (helpOpen) return;
	helpOpen = true;
	try {
		const key = (action: any, fallback: string) => {
			const bound = oneLine(keyText(action), 40).split("/")[0]; // the first of several bindings
			return bound ? bound.replace("escape", "esc").replace(/(^|\+)([a-z])/g, (_all, before, letter) => before + letter.toUpperCase()) : fallback;
		};
		const commands = pi.getCommands();
		const keys = commands.some((c) => c.name === "clear"); // registered by keys.ts
		const text = helpText(commands, keyRows(keys, key));
		await ctx.ui.custom<void>((tui, theme, _keybindings, done) => new Pager(text, theme, () => Math.floor(tui.terminal.rows * 0.9), () => done()), {
			overlay: true,
			overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" },
		});
	} finally {
		helpOpen = false;
	}
}

// ---------------------------------------------------------------------------------------------
// Safe drawing of answers and prompts
// ---------------------------------------------------------------------------------------------

/** What acts on the terminal or reorders text. Newline and tab stay. */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

/**
 * Text that only ever draws text. A model can be talked into writing escape sequences, which could
 * fill the clipboard, clear the screen or imitate a prompt. Colour codes go as a whole; of anything
 * else the harmless rest stays visible, so an attempt can be seen. `own` lists the sequences of the
 * theme, which Pi's diagrams contain already.
 */
export function drawable(text: string, own: ReadonlySet<string> = new Set()): string {
	if (!CONTROLS.test(text)) return text;
	return text
		.split(/((?:\x1b\[|\x9b)[0-9;:]*m)/)
		.map((part, i) => (i % 2 ? (own.has(part) ? part : "") : part.replace(new RegExp(CONTROLS, "g"), "")))
		.join("");
}

const DIAGRAM_COLORS = ["borderMuted", "text", "accent", "muted", "warning"];

function themeCodes(theme: Paint | undefined): Set<string> {
	const codes = new Set<string>();
	try {
		for (const color of DIAGRAM_COLORS) for (const code of theme!.fg(color, theme!.bold("x")).match(/\x1b\[[0-9;:]*m/g) ?? []) codes.add(code);
	} catch {} // no theme yet: diagrams lose their colours, nothing else
	return codes;
}

const MAX_NESTING = 24;
const MAX_INDENT = 100;
const MAX_EMPHASIS = 300;

/**
 * Markdown that Pi can draw. It parses nested quotes and lists by recursion: some 1,500 levels end
 * oppi with a stack overflow, again on every resume, and fewer take seconds. Deeper levels than
 * anyone can read are flattened; code blocks stay as they are.
 */
export function shallow(markdown: string): string {
	if (markdown.length < 2 * MAX_NESTING) return markdown;
	let fence = "";
	let changed = false;
	const lines = markdown.split("\n").map((line) => {
		const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line.slice(0, 1000))?.[1];
		if (fence) {
			if (mark?.startsWith(fence)) fence = "";
			return line;
		}
		if (mark && !(mark[0] === "`" && line.trimStart().slice(mark.length).includes("`"))) {
			fence = mark;
			return line;
		}
		let out = line;
		// quote and list markers at the start of the line
		const marker = /[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))/y;
		let end = 0;
		let kept = 0;
		for (let count = 1; marker.test(line); count++) {
			end = marker.lastIndex;
			if (count <= MAX_NESTING) kept = end;
		}
		if (end > kept) out = line.slice(0, kept) + line.slice(end);
		const indent = out.search(/[^ \t]/);
		if (indent > MAX_INDENT) out = " ".repeat(MAX_INDENT) + out.slice(indent);
		// matching this many stars and underscores to each other takes seconds: draw them as they are
		let runs = 0;
		for (let i = 0; i < out.length && runs <= MAX_EMPHASIS; i++) if ("*_~".includes(out[i]) && out[i] !== out[i - 1]) runs++;
		if (runs > MAX_EMPHASIS) out = out.replace(/\\?[*_~]/g, (c) => (c.length > 1 ? c : `\\${c}`));
		if (out !== line) changed = true;
		return out;
	});
	return changed ? lines.join("\n") : markdown;
}

/** The text as one code block, which is drawn without parsing it. */
function verbatim(text: string): string {
	let longest = 2;
	for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
	const fence = "`".repeat(longest + 1);
	return `${fence}\n${text}\n${fence}`;
}

/**
 * Pi's transformer hook covers answers, thinking and prompts, but runs after the diagram parser and not
 * for conversation summaries. So the text is also made safe where every Markdown component is drawn.
 * Only the component's own copy changes, never the message.
 */
export function safeMarkdown(theme: () => Paint | undefined, component: { prototype: any } = Markdown) {
	const mark = Symbol.for("oppi.safeMarkdown");
	const original = component.prototype.render;
	if (typeof original !== "function") return;
	const plain = original[mark] ?? original; // after /reload: replace ours, not wrap it
	const checked = new WeakMap<object, string>();
	component.prototype.render = Object.assign(
		function (this: any, width: number) {
			if (typeof this.text !== "string") return plain.call(this, width);
			if (checked.get(this) !== this.text) {
				this.text = shallow(drawable(this.text, CONTROLS.test(this.text) ? themeCodes(theme()) : undefined));
				checked.set(this, this.text);
			}
			try {
				return plain.call(this, width);
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
				this.text = verbatim(this.text);
				checked.set(this, this.text);
				return plain.call(this, width);
			}
		},
		{ [mark]: plain },
	);
}

/** Colours and links, which Pi itself puts in plain text, or else any other sequence or control character. */
const PLAIN = /(\x1b\[[\d;:]*m|\x1b\]8;[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\))|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -~]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
export const plainText = (text: string) => text.replace(PLAIN, (_all, kept) => kept ?? "");

/**
 * Titles and arguments of tools from MCP servers and other extensions, and codemode scripts, are drawn
 * as they come. A model or a server could so retitle the terminal, write the clipboard or draw over a
 * question. Like safeMarkdown, this changes only what the component draws.
 */
export function safeText(component: { prototype: any } = Text) {
	const mark = Symbol.for("oppi.safeText");
	const original = component.prototype.render;
	if (typeof original !== "function") return;
	const plain = original[mark] ?? original;
	component.prototype.render = Object.assign(
		function (this: any, width: number) {
			if (typeof this.text === "string" && /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(this.text)) {
				const clean = plainText(this.text);
				if (clean !== this.text) this.setText(clean);
			}
			return plain.call(this, width);
		},
		{ [mark]: plain },
	);
}

// ---------------------------------------------------------------------------------------------
// Readable API errors
// ---------------------------------------------------------------------------------------------

const MARK = "\n→ ";

/** The address without credentials or query string, which can hold keys. */
function safeUrl(url: unknown): string | undefined {
	try {
		const u = new URL(String(url));
		return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/$/, "");
	} catch {
		return undefined;
	}
}

/** The title of an HTML page. indexOf on a bounded piece: a regex can take minutes on a hostile page. */
function pageTitle(page: string): string {
	const text = page.slice(0, 16 * 1024);
	const lower = text.toLowerCase();
	const open = lower.indexOf("<title");
	const start = open < 0 ? -1 : lower.indexOf(">", open);
	const end = start < 0 ? -1 : lower.indexOf("</title", start);
	return end < 0 ? "" : oneLine(text.slice(start + 1, end), 200);
}

/** Pi decides whether to retry or compact by matching the message text, so that must not change. */
function sameVerdict(message: any, errorMessage: string, contextWindow: number): boolean {
	const next = { ...message, errorMessage };
	return isRetryableAssistantError(message) === isRetryableAssistantError(next) && isContextOverflow(message, contextWindow) === isContextOverflow(next, contextWindow);
}

export function explainError(message: any, model: any, modelsFile: string): string | undefined {
	const original: unknown = message?.errorMessage;
	if (message?.role !== "assistant" || message.stopReason !== "error" || typeof original !== "string" || original.includes(MARK)) return undefined;
	const window = model?.contextWindow ?? 0;

	// a gateway's HTML page says nothing beyond its title
	// Pi prints this text as it is, so control codes from the server must not stay in it
	let text = original.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
	if (text !== original && !sameVerdict(message, text, window)) text = original.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");
	if (text !== original && !sameVerdict(message, text, window)) text = original;
	const page = text.search(/<!doctype html|<html[\s>]/i);
	if (page >= 0) {
		const title = pageTitle(text.slice(page, page + 16 * 1024));
		const short = `${text.slice(0, page)}(the server sent a web page instead of an API reply${title ? `: ${title}` : ""})`;
		if (sameVerdict(message, short, window)) text = short;
	}

	const status = /^(?:[\w -]+ error \()?(\d{3})(?!\d)/i.exec(original)?.[1];
	const url = safeUrl(model?.baseUrl);
	let hint: string | undefined;
	if (isContextOverflow(message, window)) hint = "This conversation is too long for the model. If Pi does not recover by itself, run /compact, or /new to start fresh.";
	else if (status === "401" || status === "403") hint = `The provider refused your credentials. Run /login to sign in again or replace the key (a key set in ${modelsFile} is changed there).`;
	else if (status === "404") hint = `Model or address not found. Run /model to pick another; for your own server, check baseUrl in ${modelsFile}.`;
	else if (!status && /^connection error|^request timed out|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(original))
		hint = `Could not reach ${url ?? "the provider"}. Check your network, that the server is running, and its base URL (baseUrl in ${modelsFile}).`;

	let result = text;
	if (hint && sameVerdict(message, text + MARK + hint, window)) result = text + MARK + hint;
	return result === original ? undefined : result;
}

// ---------------------------------------------------------------------------------------------
// /doctor
// ---------------------------------------------------------------------------------------------

export interface Probe {
	env: NodeJS.ProcessEnv;
	platform: string;
	nodeVersion: string;
	piVersion: string;
	pinnedPi?: string;
	osRelease: string;
	model: any;
	hasAuth: boolean;
	loginCommand: string;
	provider?: Provider;
	/** What is wrong with models.json. */
	modelsProblem?: string;
	modelsFile?: string;
	agentBin: string;
	disks: string[];
	which(name: string): boolean;
	run(command: string, args: string[]): Promise<string | undefined>;
	freeBytes(path: string): number | undefined;
}

export interface Check {
	ok: boolean;
	text: string;
	fix?: string;
}

/** The install command for this distribution. */
export function installCommand(osRelease: string, platform: string, tool: "git" | "rg" | "fd" | "wl-clipboard" | "xclip"): string {
	const ids = [...osRelease.matchAll(/^ID(?:_LIKE)?=(.*)$/gm)].flatMap((m) => m[1].replace(/["']/g, "").split(/\s+/));
	const is = (...names: string[]) => names.some((n) => ids.includes(n));
	const [manager, family] =
		platform === "darwin"
			? ["brew install", "brew"]
			: is("debian", "ubuntu")
				? ["sudo apt install", "apt"]
				: is("fedora", "rhel")
					? ["sudo dnf install", "dnf"]
					: is("arch")
						? ["sudo pacman -S", "pacman"]
						: is("suse", "opensuse", "opensuse-tumbleweed", "opensuse-leap")
							? ["sudo zypper install", "zypper"]
							: is("alpine")
								? ["sudo apk add", "apk"]
								: ["", ""];
	const name = tool === "rg" ? "ripgrep" : tool === "fd" && (family === "apt" || family === "dnf") ? "fd-find" : tool;
	return manager ? `${manager} ${name}` : `install ${name} with your package manager`;
}

const older = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }) < 0;

export async function diagnose(p: Probe): Promise<Check[]> {
	const checks: Check[] = [];
	const add = (ok: boolean, text: string, fix?: string) => checks.push(ok ? { ok, text } : { ok, text, fix });
	const install = (tool: Parameters<typeof installCommand>[2]) => installCommand(p.osRelease, p.platform, tool);

	add(!older(p.nodeVersion, "22.19.0"), `Node ${p.nodeVersion} (needs 22.19 or newer)`, "nvm install 22   (or download from https://nodejs.org/en/download)");
	add(
		!p.pinnedPi || p.pinnedPi === p.piVersion,
		p.pinnedPi && p.pinnedPi !== p.piVersion ? `Pi ${p.piVersion}, but oppi is tested with ${p.pinnedPi}` : `Pi ${p.piVersion}`,
		`cd ${shellQuote(join(here, "..", "lock"))} && npm ci --ignore-scripts`,
	);

	if (!hasModel(p.model)) add(false, "No model selected", `${p.loginCommand}, then /model`);
	else {
		const name = `${oneLine(p.model.provider)}/${oneLine(p.model.id)}`;
		add(p.hasAuth, p.hasAuth ? `Model ${name}, credentials ${p.provider ? `from ${p.provider.source}` : "configured"} (not tested against the server)` : `Model ${name} has no credentials`, p.loginCommand);
		if (p.provider?.unchosen) add(false, `You have not chosen ${p.provider.name}: ${p.provider.unchosen}`, `/model to pick another, or save a default with ${p.loginCommand === "/setup" ? "/setup" : "Ctrl+S in /model"}`);
	}
	if (p.modelsProblem) add(false, p.modelsProblem, `edit ${shellQuote(p.modelsFile ?? "models.json")}, then run /reload`);

	for (const tool of ["git", "rg", "fd"] as const) {
		const found = p.which(tool) || (tool === "fd" && p.which("fdfind")) || existsSync(join(p.agentBin, tool));
		add(found, found ? `${tool} found` : `${tool} not found`, install(tool));
	}

	// a tool that copies for programs on this machine; over SSH it would fill the wrong clipboard
	let copies = p.platform === "darwin";
	if (p.platform === "linux") {
		if (p.env.WAYLAND_DISPLAY) {
			const found = p.which("wl-copy") && p.which("wl-paste");
			copies = found;
			add(found, found ? "Clipboard: wl-clipboard (Wayland)" : "Clipboard: wl-copy/wl-paste missing (Wayland)", install("wl-clipboard"));
		} else if (p.env.DISPLAY) {
			const found = p.which("xclip") || p.which("xsel");
			copies = found;
			add(found, found ? `Clipboard: ${p.which("xclip") ? "xclip" : "xsel (pasting images also needs xclip)"} (X11)` : "Clipboard: xclip missing (X11)", install("xclip"));
		} else add(true, "Clipboard: no display (SSH or console); copying relies on your terminal supporting OSC 52");
	}

	if (p.env.TMUX) {
		const option = async (name: string) => {
			const value = await p.run("tmux", ["show-options", "-gqv", name]);
			return value === undefined ? undefined : oneLine(value, 40);
		};
		const local = !p.env.SSH_CONNECTION && !p.env.SSH_TTY && !p.env.SSH_CLIENT;
		const reload = "then run: tmux source-file ~/.tmux.conf";
		const keys = await option("extended-keys");
		const clip = await option("set-clipboard");
		if (keys === undefined || clip === undefined) add(false, "Could not query tmux", "tmux show-options -g");
		else {
			add(keys === "on" || keys === "always", `tmux extended-keys is ${keys || "unsupported"} (Shift+Enter needs it)`, `add to ~/.tmux.conf: set -g extended-keys on   ${reload}`);
			const spare = clip !== "on" && local && copies;
			add(clip === "on" || spare, `tmux set-clipboard is ${clip || "unset"} (${spare ? "fine here: copying uses the clipboard tool" : "copying needs on"})`, `add to ~/.tmux.conf: set -g set-clipboard on   ${reload}`);
		}
	}

	const locale = p.env.LC_ALL || p.env.LC_CTYPE || p.env.LANG || "";
	const utf8 = /utf-?8/i.test(locale);
	add(utf8, `Locale ${oneLine(locale) || "not set"}${utf8 ? "" : " is not UTF-8 (symbols may look broken)"}`, `${p.env.LC_ALL ? "unset LC_ALL; " : ""}export LANG=C.UTF-8 LC_CTYPE=C.UTF-8   (add to your shell profile)`);

	const seen = new Set<number>();
	for (const path of new Set(p.disks)) {
		const free = p.freeBytes(path);
		// paths on one filesystem report the same figure: say it once
		if (free === undefined || seen.has(free)) continue;
		seen.add(free);
		const gb = free / 1024 ** 3;
		add(gb >= 1, `${gb.toFixed(1)} GB free at ${oneLine(path)}`, `free some space; see what uses it with: df -h ${shellQuote(path)}; du -xh --max-depth=1 ${shellQuote(path)} | sort -h`);
	}
	return checks;
}

/** Quoted for bash and zsh, and safe to print: control and invisible characters become escapes. */
export function shellQuote(text: string): string {
	if (/^[\w./~-]+$/.test(text)) return text;
	if (!/[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return `'${text.replaceAll("'", `'\\''`)}'`;
	const bytes = (char: string) => [...Buffer.from(char)].map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("");
	// escape every byte that is not plainly safe, so that no hex escape runs into a following digit
	return `$'${text.replace(/[^\w./ -]/gu, bytes)}'`;
}

export function doctorText(checks: Check[]): string {
	const bad = checks.filter((c) => !c.ok).length;
	return [
		bad ? `oppi doctor: ${bad} problem${bad === 1 ? "" : "s"} found` : "oppi doctor: everything looks good",
		...checks.flatMap((c) => (c.ok ? [`  ✓ ${c.text}`] : [`  ✗ ${c.text}`, `      fix: ${c.fix}`])),
	].join("\n");
}

const read = (path: string) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
};

function probe(ctx: ExtensionContext, commands: Set<string>): Probe {
	const env = process.env;
	let pinnedPi: string | undefined;
	try {
		pinnedPi = JSON.parse(read(join(here, "..", "lock", "package.json"))).dependencies?.["@earendil-works/pi-coding-agent"];
	} catch {}
	return {
		env,
		platform: process.platform,
		nodeVersion: process.versions.node,
		piVersion: VERSION,
		pinnedPi,
		osRelease: read("/etc/os-release"),
		model: ctx.model,
		hasAuth: hasModel(ctx.model) && ctx.modelRegistry.hasConfiguredAuth(ctx.model!),
		provider: providerOf(ctx),
		modelsProblem: configProblem(ctx.modelRegistry.getError()),
		modelsFile: join(getAgentDir(), "models.json"),
		loginCommand: commands.has("setup") ? "/setup" : "/login",
		agentBin: join(getAgentDir(), "bin"),
		disks: [ctx.cwd, getAgentDir(), "/tmp"],
		which: (name) =>
			(env.PATH ?? "").split(delimiter).some((dir) => {
				try {
					accessSync(join(dir || ".", name), constants.X_OK);
					return true;
				} catch {
					return false;
				}
			}),
		run: (command, args) => new Promise((resolve) => execFile(command, args, { timeout: 3000 }, (error, stdout) => resolve(error ? undefined : stdout))),
		freeBytes: (path) => {
			try {
				const s = statfsSync(path);
				return s.bavail * s.bsize;
			} catch {
				return undefined;
			}
		},
	};
}

// ---------------------------------------------------------------------------------------------
// After quitting
// ---------------------------------------------------------------------------------------------

interface Session {
	isPersisted?(): boolean;
	getSessionFile(): string | undefined;
	getSessionId(): string;
	getSessionDir(): string;
	getCwd(): string;
	usesDefaultSessionDir?(): boolean;
}

/** The oppi command that reopens this conversation. Pi's own hint names `pi`, which may not be on PATH. */
export function resumeHint(session: Session, shellCwd: string): string | undefined {
	try {
		const file = session.getSessionFile();
		if (session.isPersisted?.() === false || !file || !existsSync(file)) return undefined;
		const ownDir = session.usesDefaultSessionDir?.() !== false;
		// --continue takes the folder's last written session, which need not be this one (/resume, then quit)
		const written = statSync(file).mtimeMs;
		const latest =
			ownDir &&
			readdirSync(dirname(file)).every((name) => !name.endsWith(".jsonl") || statSync(join(dirname(file), name)).mtimeMs <= written);
		const where = session.getCwd() === shellCwd ? "" : `cd ${shellQuote(session.getCwd())} && `;
		const dir = ownDir ? "" : ` --session-dir ${shellQuote(session.getSessionDir())}`;
		return `${where}oppi${dir} ${latest ? "--continue" : `--session ${session.getSessionId()}`}`;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------------------------

const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const VERBS: Record<string, string> = {
	bash: "Running a command",
	read: "Reading",
	edit: "Editing",
	write: "Writing",
	grep: "Searching",
	find: "Searching",
	ls: "Looking around",
	todo: "Planning",
};

/**
 * Hide Pi's list of loaded extensions, prompts and themes at startup unless the user has set
 * quietStartup. Pi has no flag for it, and writing the setting would change plain `pi` as well, so
 * this answers for the unset case in this process. `--verbose` still shows the list.
 */
export function quietByDefault(manager: { prototype: any } = SettingsManager) {
	const mark = Symbol.for("oppi.quietStartup");
	const original = manager.prototype.getQuietStartup;
	if (typeof original !== "function" || original[mark]) return;
	manager.prototype.getQuietStartup = Object.assign(
		function (this: SettingsManager) {
			const value = original.call(this);
			const unset = this.getGlobalSettings().quietStartup === undefined && this.getProjectSettings().quietStartup === undefined;
			return value === false && unset ? "header" : value;
		},
		{ [mark]: true },
	);
}

export default function oppiLook(pi: ExtensionAPI) {
	let tui = false;
	let registered = false;
	const running = new Map<string, string>();

	// Not in session_start: on /reload Pi redraws the transcript before that. Without a TUI nothing draws.
	// Pi's theme object follows theme changes, and is kept over /reload for that redraw.
	const drawing: { theme?: Paint } = ((globalThis as any)[Symbol.for("oppi.look")] ??= {});
	pi.registerMarkdownTransformer((markdown) => drawable(markdown, CONTROLS.test(markdown) ? themeCodes(drawing.theme) : undefined));
	safeMarkdown(() => drawing.theme);
	safeText();

	const names = () => new Set(pi.getCommands().map((c) => c.name));
	const working = (ctx: ExtensionContext) => {
		const tool = [...running.values()].at(-1);
		ctx.ui.setWorkingMessage(`${tool === undefined ? "Thinking" : (VERBS[tool] ?? "Working")}… (${(keyText("app.interrupt") || "esc").replace(/^escape$/, "esc")} to interrupt)`);
	};
	const spinner = (ctx: ExtensionContext) => ctx.ui.setWorkingIndicator({ frames: FRAMES.map((f) => ctx.ui.theme.fg("accent", f)), intervalMs: 120 });

	function register() {
		if (registered) return;
		registered = true;
		pi.registerCommand("help", {
			description: "How to use oppi, and every command",
			handler: async (_args, ctx) => showHelp(pi, ctx),
		});
		pi.registerCommand("doctor", {
			description: "Check your setup and show how to fix problems",
			handler: async (_args, ctx) => {
				const checks = await diagnose(probe(ctx, names()));
				ctx.ui.notify(doctorText(checks), "info");
			},
		});
	}

	pi.on("session_start", (_event, ctx) => {
		tui = ctx.mode === "tui";
		running.clear();
		if (!tui) return;
		quietByDefault();
		drawing.theme = ctx.ui.theme;
		register();
		spinner(ctx);
		if (SettingsManager.create(ctx.cwd, getAgentDir()).getQuietStartup() === true) return;
		const cwd = ctx.cwd;
		const day = Math.floor(Date.now() / 86_400_000);
		// the header renders on every frame, and this reads the settings file
		let provider: { value?: Provider; model: any; choices: number; at: number } | undefined;
		const providerNow = () => {
			if (provider?.model !== ctx.model || provider?.choices !== choices() || Date.now() - provider!.at > 2000) provider = { value: providerOf(ctx), model: ctx.model, choices: choices(), at: Date.now() };
			return provider!.value;
		};
		ctx.ui.setHeader((_tui, theme) => ({
			invalidate() {},
			render(width: number) {
				let model: any;
				let to: Provider | undefined;
				try {
					model = ctx.model;
					to = providerNow();
				} catch {
					// the context goes stale while Pi swaps sessions
				}
				return headerLines({ model, cwd, home: process.env.HOME, commands: names(), day, provider: to }, width, theme);
			},
		}));
	});

	// Makes the theme known to Pi (it shows up in /settings). Pi registers it after this handler
	// returns, so it can only be applied on a later tick.
	pi.on("resources_discover", (_event, ctx) => {
		const path = join(here, "theme", "oppi.json");
		if (!existsSync(path)) return;
		if (ctx.mode === "tui" && SettingsManager.create(ctx.cwd, getAgentDir()).getTheme() === undefined) {
			setTimeout(() => {
				try {
					// wait out the terminal's color reply, so a light terminal is recognised
					if (ctx.ui.theme.appearance === "light") return;
					const theme = ctx.ui.getTheme("oppi");
					// an instance, not a name: setTheme("oppi") would be saved to the user's settings
					if (theme) ctx.ui.setTheme(theme);
					spinner(ctx);
				} catch {
					// the session was replaced in the meantime
				}
			}, 150).unref?.();
		}
		return { themePaths: [path] };
	});

	// Pi prints its hint after the extensions have shut down, so ours waits for the process to exit
	pi.on("session_shutdown", (event, ctx) => {
		if (!tui || event.reason !== "quit" || !process.stdout.isTTY) return;
		const command = resumeHint(ctx.sessionManager, process.cwd());
		if (command) process.once("exit", () => process.stdout.write(`With oppi, run: ${command}\n`));
	});

	pi.on("agent_start", (_event, ctx) => {
		running.clear();
		if (tui) working(ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		running.set(event.toolCallId, event.toolName);
		if (tui) working(ctx);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		running.delete(event.toolCallId);
		if (tui) working(ctx);
	});

	pi.on("message_end", (event, ctx) => {
		if (!tui) return;
		const message = event.message as any;
		const errorMessage = explainError(message, ctx.model, join(getAgentDir(), "models.json").replace(process.env.HOME || "\0", "~"));
		if (errorMessage) return { message: { ...message, errorMessage } };
	});
}
