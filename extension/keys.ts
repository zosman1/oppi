/**
 * oppi keys: the keys and commands Claude Code users press without thinking. Interactive sessions
 * only: `--print`, `--mode json` and RPC runs are exactly as without this extension.
 *
 *   /clear /exit /cost /config   as in Claude Code. An unknown /word is reported, with the closest
 *                command, and never sent to the model; the text stays in the editor.
 *   Ctrl+C       interrupts; when idle clears the draft, then a second press within 2s exits.
 *   Shift+Tab    next permission mode (auto, default, accept-edits, plan; never bypass).
 *   Esc Esc      clears the draft, or opens /rewind when there is none. One Esc still interrupts.
 *   Ctrl+R       searches earlier prompts and puts the chosen one in the editor, without sending it.
 *   ?            on an empty prompt shows the shortcuts.
 *   Sending a message jumps to the end of the conversation; an interruption reads "Interrupted".
 *
 * Cleared drafts go to the editor's history, so Up brings them back. Keys are only looked at while
 * the prompt has focus; dialogs get theirs untouched. Load this before attach.ts, so that a rejected
 * command is not processed for attachments.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, Input, isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const EXIT_WINDOW_MS = 2_000;
const DOUBLE_ESC_MS = 800;

// ---------------------------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------------------------

/** Pi's own commands; pi.getCommands() leaves them out. True when Pi accepts arguments. */
const BUILTINS: Record<string, boolean> = {
	settings: false,
	model: true,
	tree: false,
	thinking: true,
	"scoped-models": false,
	export: true,
	import: true,
	share: false,
	bug: true,
	copy: false,
	name: true,
	session: false,
	changelog: false,
	hotkeys: false,
	fork: false,
	clone: false,
	trust: false,
	login: true,
	logout: false,
	new: false,
	compact: true,
	resume: false,
	reload: false,
	debug: false,
	quit: false,
};

/** Claude Code names whose counterpart here is spelled differently. */
const ELSEWHERE: Record<string, string> = {
	reset: "clear",
	usage: "cost",
	stats: "cost",
	context: "cost",
	status: "session",
	undo: "rewind",
	checkpoint: "rewind",
	branch: "fork",
	rename: "name",
	continue: "resume",
	effort: "thinking",
	theme: "settings",
	keybindings: "hotkeys",
	feedback: "bug",
	"release-notes": "changelog",
	"allowed-tools": "permissions",
	"remote-control": "remote",
	rc: "remote",
	tasks: "todos",
};

/** Edit distance where swapping two neighbouring letters counts as one mistake. */
export function distance(a: string, b: string): number {
	let before: number[] = [];
	let last = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			const same = a[i - 1] === b[j - 1];
			row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (same ? 0 : 1));
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
		}
		before = last;
		last = row;
	}
	return last[b.length];
}

const bare = (name: string) => name.toLowerCase().replace(/^skill:/, "");

/** The command the user most likely meant, if any comes close. */
export function closest(typed: string, names: string[]): string | undefined {
	const word = bare(typed);
	const same = names.find((n) => bare(n) === word);
	if (same) return same;
	const known = ELSEWHERE[word];
	if (known && names.includes(known)) return known;
	let best: { name: string; score: number } | undefined;
	for (const name of names) {
		const other = bare(name);
		let score = distance(word, other);
		if (word.length >= 2 && other.startsWith(word)) score = Math.min(score, 1);
		if (score <= Math.max(1, Math.floor(Math.max(word.length, other.length) / 3)) && (!best || score < best.score)) best = { name, score };
	}
	return best?.name;
}

/**
 * What to tell the user about a message that starts with / but is not a command, or undefined when
 * the message is fine to send: paths (/etc/hosts, /tmp), templates, skills and ordinary text.
 * Called for messages Pi did not run itself, so a command that does exist was typed in a way that
 * would have sent it to the model.
 */
export function commandProblem(text: string, commands: { name: string; source?: string }[], exists: (path: string) => boolean = existsSync): string | undefined {
	if (text === "/") return "Type a command after /, for example /help.";
	const name = /^\/([\p{L}\p{N}_:-]+)(?=\s|$)/u.exec(text)?.[1];
	if (!name) return undefined;
	const command = commands.find((c) => c.name === name);
	if (command?.source === "extension") return `/${name} was not run: put its arguments on the same line, after a space.`;
	if (command) return undefined;
	if (Object.hasOwn(BUILTINS, name)) {
		return !BUILTINS[name] && text.length > name.length + 1 ? `/${name} was not run: it takes no arguments.` : `/${name} was not run: type it on one line and press Enter.`;
	}
	if (!name.includes(":") && exists(`/${name}`)) return undefined;
	const near = closest(name, [...commands.map((c) => c.name), ...Object.keys(BUILTINS).filter((n) => n !== "debug")]);
	return `Unknown command: /${name}.${near ? ` Did you mean /${near}?` : " /help lists the commands."}`;
}

/** Whether a menu entry is what the typed name begins, by the name or a word in it (/dir for /add-dir). */
export function completes(typed: string, name: string): boolean {
	const plain = (s: string) => s.toLowerCase().replace(/[:_-]/g, "");
	const words = name.split(/[:_-]/);
	return words.some((_, i) => plain(words.slice(i).join("")).startsWith(plain(typed)));
}

const count = (n: number) => (n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(2)}M`);

/** /cost, counted as Pi's /session does: every reply in the session file, on all branches. */
export function costText(entries: any[], context?: { tokens: number | null; contextWindow: number; percent: number | null }): string {
	const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const entry of entries) {
		const usage = entry.type === "message" ? entry.message?.usage : entry.usage;
		if (!usage) continue;
		for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) sum[key] += Number(usage[key]) || 0;
		sum.cost += Number(usage.cost?.total) || 0;
	}
	const tokens = sum.input + sum.output + sum.cacheRead + sum.cacheWrite;
	const cost = sum.cost > 0 ? `$${sum.cost.toFixed(sum.cost < 0.1 ? 4 : 2)}` : tokens ? "unknown (no prices are set for this model)" : "$0";
	const cache = sum.cacheRead || sum.cacheWrite ? ` · ${count(sum.cacheRead)} cache read · ${count(sum.cacheWrite)} cache write` : "";
	const lines = [`Session cost: ${cost}`, `Tokens: ${count(sum.input)} in · ${count(sum.output)} out${cache}`];
	if (context?.tokens != null && context.percent != null) lines.push(`Context: ${count(context.tokens)} of ${count(context.contextWindow)} (${Math.round(context.percent)}%)`);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Permission modes and shortcuts
// ---------------------------------------------------------------------------------------------

const CYCLE = ["auto", "default", "accept-edits", "plan"];
const MODE_HINT: Record<string, string> = {
	auto: "auto mode",
	default: "default mode: asks before changes",
	"accept-edits": "accept-edits mode: file edits run, commands ask",
	plan: "plan mode: read-only until you approve a plan",
};

/** Bypass is never entered with the key; leaving it goes to auto. */
export const nextMode = (mode: string) => CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length];

export function shortcutLines(width: number, modes: boolean): string[] {
	const rows: [string, string][] = [
		["/", "commands"],
		["@", "mention a file"],
		["!", "run a shell command"],
		["Shift+Enter", "new line"],
		["Esc", "interrupt"],
		["Esc Esc", "clear draft, or rewind"],
		["Ctrl+C", "interrupt, clear, exit"],
		...(modes ? ([["Shift+Tab", "permission mode"]] as [string, string][]) : []),
		["Ctrl+R", "search earlier prompts"],
		["Up", "previous prompt"],
		["Alt+Enter", "queue for after this turn"],
		["Ctrl+O", "expand tool output"],
		["Ctrl+G", "edit in $EDITOR"],
		["/help", "everything else"],
	];
	const columns = Math.max(1, Math.min(3, Math.floor((width - 2) / 38)));
	const height = Math.ceil(rows.length / columns);
	return Array.from({ length: height }, (_, i) => {
		const cells = Array.from({ length: columns }, (_, c) => rows[i + c * height]).filter(Boolean);
		return truncateToWidth(`  ${cells.map(([key, what]) => `${key.padEnd(11)} ${what}`.padEnd(38)).join("")}`.trimEnd(), width);
	});
}

// ---------------------------------------------------------------------------------------------
// "Interrupted"
// ---------------------------------------------------------------------------------------------

/** Pi's red texts for something the user stopped, reworded; undefined for real errors. */
export function interruptedText(text: string): string | undefined {
	if (text === "Operation aborted" || text === "Error: Operation aborted") return "Interrupted";
	if (text === "Error: Compaction cancelled") return "Compaction cancelled";
	return /^Aborted after \d+ retry attempts?$|^Error: Retry failed after \d+ attempts?: Retry cancelled$/.test(text) ? "Interrupted while retrying" : undefined;
}

/**
 * Stopping a tool makes Pi record the next, never sent request as an ordinary error with a system
 * text ("This operation was aborted"). Gives it Pi's text for an interruption, unless that would
 * change whether Pi retries. The stop reason stays, and the model never sees either.
 */
export function stoppedError(message: any): any {
	if (message?.role !== "assistant" || message.stopReason !== "error" || message.content?.length) return undefined;
	const next = { ...message, errorMessage: "Operation aborted" };
	return isRetryableAssistantError(message) === isRetryableAssistantError(next) ? next : undefined;
}

const PATCHED = Symbol.for("oppi:interrupted");

/**
 * Pi overwrites the message's text after extensions have seen it, and gives no hook for how it is
 * drawn. So only the drawing changes: the few exact texts above, when about to be coloured as an
 * error. The messages, and with them retries, the session file and the model's view, stay as they are.
 */
export function calmInterruptions(theme: any): void {
	const prototype = theme?.constructor?.prototype;
	const original = prototype?.fg;
	if (typeof original !== "function" || original[PATCHED]) return;
	const fg = function (this: any, color: string, text: string) {
		const calm = color === "error" && typeof text === "string" && text.length < 80 ? interruptedText(text) : undefined;
		return calm === undefined ? original.call(this, color, text) : original.call(this, "muted", calm);
	};
	(fg as any)[PATCHED] = true;
	prototype.fg = fg;
}

// ---------------------------------------------------------------------------------------------
// Prompt history (Ctrl+R)
// ---------------------------------------------------------------------------------------------

/** What the user typed, from the lines of one session file, newest first. */
export function promptsIn(jsonl: string, cwd: string): string[] {
	const lines = jsonl.split("\n");
	try {
		// a custom session directory can hold several projects
		if (JSON.parse(lines[0]).cwd !== cwd) return [];
	} catch {
		return [];
	}
	const found: string[] = [];
	for (const line of lines) {
		if (line.length > 200_000 || !/"role":"(user|bashExecution)"/.test(line)) continue;
		try {
			const { type, message } = JSON.parse(line);
			if (type !== "message") continue;
			if (message.role === "bashExecution") found.push(`!${message.command}`);
			if (message.role !== "user") continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((part: any) => part.type === "text")
							.map((part: any) => part.text)
							.join("\n");
			if (text.trim() && !text.startsWith("<skill ")) found.push(text.trim());
		} catch {
			// a line cut off by a crash
		}
	}
	return found.reverse();
}

/** Prompts of this project's recent sessions, newest session first. Bounded, so a long history stays quick. */
export async function pastPrompts(dir: string, cwd: string, limits = { files: 50, bytes: 8 * 1024 * 1024, prompts: 1000 }): Promise<string[]> {
	if (!dir) return [];
	const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".jsonl"));
	const files = (
		await Promise.all(
			names.map(async (name) => {
				const path = join(dir, name);
				const info = await stat(path).catch(() => undefined);
				return info?.isFile() && info.size <= limits.bytes ? [{ path, time: info.mtimeMs }] : [];
			}),
		)
	).flat();
	const found = new Set<string>();
	for (const { path } of files.sort((a, b) => b.time - a.time).slice(0, limits.files)) {
		for (const prompt of promptsIn(await readFile(path, "utf8").catch(() => ""), cwd)) found.add(prompt);
		if (found.size >= limits.prompts) break;
	}
	return [...found].slice(0, limits.prompts);
}

/** Every word must appear, in any order and case. */
export function searchPrompts(prompts: string[], query: string): string[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return prompts.filter((prompt) => {
		const text = prompt.toLowerCase();
		return words.every((word) => text.includes(word));
	});
}

const ROWS = 8;
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();

export class PromptSearch {
	private input = new Input({ prompt: "", placeholder: "type to search" });
	private selected = 0;
	private matches: string[];
	private prompts: string[];
	private theme: any;
	private done: (prompt?: string) => void;
	constructor(prompts: string[], theme: any, done: (prompt?: string) => void) {
		this.prompts = this.matches = prompts;
		this.theme = theme;
		this.done = done;
	}
	get focused() {
		return this.input.focused;
	}
	set focused(value: boolean) {
		this.input.focused = value;
	}
	/** Older prompts, read from disk after the picker opened. */
	add(prompts: string[]) {
		this.prompts = [...new Set([...this.prompts, ...prompts])];
		this.matches = searchPrompts(this.prompts, this.input.getValue());
	}
	invalidate() {}
	handleInput(data: string) {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "\x1b\x1b") return this.done();
		if (matchesKey(data, "enter") || matchesKey(data, "tab")) return this.done(this.matches[this.selected]);
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+r") || matchesKey(data, "ctrl+n")) {
			this.selected = Math.max(0, Math.min(this.selected + 1, this.matches.length - 1));
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			this.selected = Math.max(0, this.selected - 1);
			return;
		}
		const before = this.input.getValue();
		this.input.handleInput(data);
		if (this.input.getValue() === before) return;
		this.matches = searchPrompts(this.prompts, this.input.getValue());
		this.selected = 0;
	}
	render(width: number): string[] {
		const { theme } = this;
		const inner = Math.max(1, width - 4);
		const box = (line: string) => {
			const cut = truncateToWidth(line, inner);
			return `${theme.fg("border", "│")} ${cut}${" ".repeat(Math.max(0, inner - visibleWidth(cut)))} ${theme.fg("border", "│")}`;
		};
		const edge = (left: string, right: string, label: string) => {
			const text = truncateToWidth(label ? ` ${label} ` : "", Math.max(0, width - 4));
			return theme.fg("border", `${left}─`) + theme.fg("muted", text) + theme.fg("border", `${"─".repeat(Math.max(0, width - 3 - visibleWidth(text)))}${right}`);
		};
		const first = Math.max(0, Math.min(this.selected - ROWS + 1, this.matches.length - ROWS));
		const rows = this.matches.slice(first, first + ROWS).map((prompt, i) => {
			const more = prompt.split("\n").length - 1;
			const note = more ? ` (+${more} line${more > 1 ? "s" : ""})` : "";
			const text = truncateToWidth(oneLine(prompt.slice(0, 1000)), Math.max(1, inner - 2 - note.length));
			return first + i === this.selected ? theme.fg("accent", `› ${text}`) + theme.fg("dim", note) : `  ${text}${theme.fg("dim", note)}`;
		});
		if (!rows.length) rows.push(theme.fg("muted", this.prompts.length ? "  No match" : "  No earlier prompts"));
		return [
			edge("╭", "╮", "Search earlier prompts"),
			box(this.input.render(inner)[0] ?? ""),
			...rows.map(box),
			edge("╰", "╯", "↑↓ or Ctrl+R choose · Enter put in prompt · Esc cancel"),
		];
	}
}

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

/** Pi's prompt editor, told apart from dialogs by the handlers only it has. */
function promptEditor(component: any): any {
	return component && component.actionHandlers instanceof Map && typeof component.getText === "function" && typeof component.setText === "function" ? component : undefined;
}

const bashRuns = (ctx: ExtensionContext) => ctx.sessionManager.getEntries().filter((e: any) => e.type === "message" && e.message.role === "bashExecution").length;

export default function oppiKeys(pi: ExtensionAPI) {
	let active: ExtensionContext | undefined;
	let tui: any;
	let registered = false;
	let stopListening: (() => void) | undefined;

	/** Known once permissions.ts has announced it; without that, Shift+Tab is left to Pi. */
	let mode: string | undefined;
	/** `!command` runs do not count as work for ctx.isIdle(); holds the runs recorded before this one. */
	let userBash: number | undefined;
	let clearing = false;

	let exitUntil = 0;
	let interruptedAt = 0;
	let escapedAt = 0;
	/** Text for which the user moved through the command menu, so its highlighted entry is a choice. */
	let chosenFor: string | undefined;

	let help = false;
	let hint = "";
	let hintTimer: ReturnType<typeof setTimeout> | undefined;

	const redraw = () => tui?.requestRender?.();
	const showHint = (text: string, ms = EXIT_WINDOW_MS) => {
		clearTimeout(hintTimer);
		hint = text;
		if (text) {
			hintTimer = setTimeout(() => {
				hint = "";
				redraw();
			}, ms);
			hintTimer.unref?.();
		}
		redraw();
	};
	const focusedEditor = () => promptEditor(tui?.getFocusedComponent?.());
	const toEnd = () => {
		// only the fullscreen renderer scrolls by itself; undocumented, so it may go away
		if (typeof tui?.scrollToBottom === "function") tui.scrollToBottom();
	};

	const bashRunning = (ctx: ExtensionContext) => {
		if (userBash !== undefined && bashRuns(ctx) !== userBash) userBash = undefined;
		return userBash !== undefined;
	};

	function clearDraft(ctx: ExtensionContext, editor: any) {
		const text = ctx.ui.getEditorText();
		if (text.trim()) editor.addToHistory?.(text);
		editor.setText("");
	}

	function quit(ctx: ExtensionContext, editor: any) {
		// Pi's own /quit leaves at once, ctx.shutdown() only when the turn is over
		if (typeof editor?.onSubmit === "function") editor.onSubmit("/quit");
		else ctx.shutdown();
	}

	function interrupt(ctx: ExtensionContext, editor: any) {
		userBash = undefined;
		// Pi's Esc handler stops whatever is running: a reply, a retry, compaction or a ! command
		if (typeof editor.onEscape === "function") editor.onEscape();
		else ctx.abort();
	}

	function onCtrlC(ctx: ExtensionContext, editor: any) {
		const now = Date.now();
		escapedAt = 0;
		if (!ctx.isIdle() || bashRunning(ctx)) {
			if (interruptedAt && now < exitUntil) return quit(ctx, editor);
			if (now - interruptedAt < EXIT_WINDOW_MS) {
				exitUntil = now + EXIT_WINDOW_MS;
				showHint("Still stopping. Press Ctrl+C again to exit");
			} else exitUntil = 0;
			interruptedAt = now;
			return interrupt(ctx, editor);
		}
		interruptedAt = 0;
		if (!editor.getText() && now < exitUntil) return quit(ctx, editor);
		if (editor.getText()) clearDraft(ctx, editor);
		exitUntil = now + EXIT_WINDOW_MS;
		showHint("Press Ctrl+C again to exit");
	}

	function onEscape(ctx: ExtensionContext, editor: any, twice: boolean, repeat: boolean) {
		// the terminal sends two quick presses as one sequence, which Pi would ignore
		const pass = twice ? { data: "\x1b" } : undefined;
		if (editor.isShowingAutocomplete?.() || !ctx.isIdle() || bashRunning(ctx)) {
			escapedAt = 0;
			if (!editor.isShowingAutocomplete?.()) userBash = undefined;
			return pass;
		}
		if (repeat) return { consume: true };
		const text: string = editor.getText();
		if (text.trim() === "!") return pass; // leaves shell mode
		const now = Date.now();
		if (!twice && now - escapedAt >= DOUBLE_ESC_MS) {
			escapedAt = now;
			if (text) showHint("Press Esc again to clear", DOUBLE_ESC_MS);
			// not passed on: Pi's own double Esc would open its session tree
			return { consume: true };
		}
		escapedAt = 0;
		if (text) {
			clearDraft(ctx, editor);
			showHint("Draft cleared. Up brings it back");
		} else {
			showHint("");
			pi.events.emit("oppi:open-rewind", { ctx });
		}
		return { consume: true };
	}

	function onShiftTab(ctx: ExtensionContext) {
		const next = nextMode(mode as string);
		pi.events.emit("oppi:set-mode", {
			mode: next,
			done(ok: boolean, error?: string) {
				if (ok) showHint(`${MODE_HINT[next]} (Shift+Tab for the next)`);
				else ctx.ui.notify(`Could not switch to ${next}${error ? `: ${error}` : ""}`, "warning");
			},
		});
	}

	async function searchHistory(ctx: ExtensionContext, editor: any) {
		const known: string[] = Array.isArray(editor.history) ? [...new Set<string>(editor.history)] : [];
		// an overlay: replacing the editor would drop the contents of collapsed pastes in the draft
		const chosen = await ctx.ui.custom<string | undefined>(
			(ui: any, theme: any, _keys: any, done: (value?: string) => void) => {
				const search = new PromptSearch(known, theme, done);
				pastPrompts(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getCwd()).then(
					(older) => {
						search.add(older);
						ui.requestRender();
					},
					() => {},
				);
				return search as any;
			},
			{ overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%", margin: { bottom: 1 } } },
		);
		if (!chosen) return;
		clearDraft(ctx, editor);
		editor.setText(chosen);
		redraw();
	}

	/** Enter runs the menu's highlighted entry. Pi's match is loose (/ext offers /exit), so a typo could run something else. */
	function onEnter(editor: any) {
		const typed = /^\/([\w:-]+)$/.exec(editor.getText())?.[1];
		if (!typed || chosenFor === editor.getText() || !editor.isShowingAutocomplete?.()) return;
		const value = editor.autocompleteList?.getSelectedItem?.()?.value;
		if (typeof value === "string" && !completes(typed, value.replace(/^\//, "")) && typeof editor.cancelAutocomplete === "function") editor.cancelAutocomplete();
	}

	function onKey(data: string, ctx: ExtensionContext): { consume?: boolean; data?: string } | undefined {
		// pastes, mouse and terminal reports are none of ours
		if (data.length > 32 || isKeyRelease(data)) return undefined;
		const key = parseKey(data);
		const printable = decodeKittyPrintable(data) ?? (key?.length === 1 ? key : undefined);
		if (key === undefined && printable === undefined) return undefined;
		const editor = focusedEditor();
		if (!editor) return undefined;

		const twice = data === "\x1b\x1b";
		const escape = twice || matchesKey(data, "escape");
		const question = printable === "?" && editor.getText() === "";
		if (help) {
			help = false;
			redraw();
			if (escape || question) return { consume: true };
		} else if (question) {
			help = true;
			redraw();
			return { consume: true };
		}
		if (escape) return onEscape(ctx, editor, twice, isKeyRepeat(data));
		escapedAt = 0;

		if (matchesKey(data, "ctrl+c")) {
			if (!isKeyRepeat(data)) onCtrlC(ctx, editor);
			return { consume: true };
		}
		if (matchesKey(data, "shift+tab") && mode !== undefined) {
			onShiftTab(ctx);
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+r")) {
			searchHistory(ctx, editor).catch((error) => ctx.ui.notify(`Could not search the history: ${(error as Error).message}`, "warning"));
			return { consume: true };
		}
		if (matchesKey(data, "enter")) onEnter(editor);
		else if (editor.isShowingAutocomplete?.() && ["up", "down", "pageUp", "pageDown"].includes(key ?? "")) chosenFor = editor.getText();
		else if (printable !== undefined || key === "backspace") chosenFor = undefined;
		return undefined;
	}

	function register() {
		if (registered) return;
		registered = true;
		pi.registerCommand("clear", {
			description: "Start a new conversation; /resume returns to this one",
			handler: async (args, ctx) => {
				if (clearing) return;
				clearing = true;
				try {
					if (!ctx.isIdle()) {
						ctx.ui.notify("/clear will run when this turn is over. Esc stops the turn.", "info");
						await ctx.waitForIdle();
					}
					const name = args.trim();
					if (name) pi.setSessionName(name);
					const used = ctx.sessionManager.getEntries().some((e: any) => e.type === "message");
					await ctx.newSession({
						withSession: async (next) => next.ui.notify(`New conversation.${used ? " /resume returns to the previous one." : ""}`, "info"),
					});
				} finally {
					clearing = false;
				}
			},
		});
		pi.registerCommand("exit", {
			description: "Exit",
			handler: async (_args, ctx) => quit(ctx, focusedEditor()),
		});
		pi.registerCommand("cost", {
			description: "Tokens and cost of this session",
			handler: async (_args, ctx) => ctx.ui.notify(costText(ctx.sessionManager.getEntries(), ctx.getContextUsage()), "info"),
		});
		pi.registerCommand("config", {
			description: "Open the settings (same as /settings)",
			handler: async (args, ctx) => {
				if (args.trim()) ctx.ui.notify("/config does not take values here; choose them in the list.", "info");
				const editor = focusedEditor();
				if (typeof editor?.onSubmit === "function") editor.onSubmit("/settings");
				else ctx.ui.notify("Type /settings to change settings.", "info");
			},
		});
	}

	pi.events.on("oppi:mode", (data: any) => {
		if (typeof data?.mode === "string") mode = data.mode;
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		active = ctx;
		userBash = undefined;
		register();
		calmInterruptions(ctx.ui.theme);
		ctx.ui.setWidget(
			"oppi-keys",
			(ui: any, theme: any) => {
				tui = ui;
				return {
					invalidate() {},
					render(width: number) {
						if (help) return shortcutLines(width, mode !== undefined).map((line) => theme.fg("muted", line));
						return hint ? [theme.fg("muted", truncateToWidth(`  ${hint}`, width))] : [];
					},
				};
			},
			{ placement: "belowEditor" },
		);
		stopListening?.();
		stopListening = ctx.ui.onTerminalInput((data) => {
			try {
				return onKey(data, ctx);
			} catch {
				return undefined; // a stale session or a changed Pi: every key keeps Pi's meaning
			}
		});
	});

	pi.on("session_shutdown", () => {
		if (!active) return;
		active = undefined;
		stopListening?.();
		stopListening = undefined;
		clearTimeout(hintTimer);
	});

	pi.on("message_end", (event, ctx) => {
		if (!active || !ctx.signal?.aborted) return;
		const message = stoppedError(event.message);
		if (message) return { message };
	});

	pi.on("user_bash", (_event, ctx) => {
		if (active) userBash = bashRuns(ctx);
	});

	pi.on("input", (event, ctx) => {
		if (!active || event.source !== "interactive") return;
		toEnd();
		const problem = commandProblem(event.text, pi.getCommands());
		if (!problem) return;
		if (!ctx.ui.getEditorText().trim()) ctx.ui.setEditorText(event.text);
		ctx.ui.notify(problem, "warning");
		return { action: "handled" };
	});
}
