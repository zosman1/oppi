/**
 * oppi ui: interactive-only conveniences. Nothing is registered unless the session runs in the TUI,
 * so `--print`, `--mode json` and RPC runs behave exactly as without this extension.
 *
 *   todo    a tool that replaces the whole task list, shown live above the editor; `/todos` prints it.
 *           State lives in the tool results, so it follows resume, fork and /tree. The live list goes
 *           away when all is done, and when you send a new prompt after the agent finished its answer.
 *   /init   asks the agent to write or improve AGENTS.md.
 *   /commit, /review   prompt templates (prompts/), shown in the transcript as typed.
 *   notify  BEL plus a desktop notification (from the terminal, else notify-send) when a run that
 *           took more than 10s finishes. OPPI_NOTIFY=0 turns it off.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ---------------------------------------------------------------------------------------------
// Todos
// ---------------------------------------------------------------------------------------------

export type Status = "pending" | "in_progress" | "completed";
export interface Todo {
	content: string;
	status: Status;
}

const STATUSES: Status[] = ["pending", "in_progress", "completed"];
const MARKS: Record<Status, string> = { pending: "☐", in_progress: "▶", completed: "✓" };
const WIDGET_LINES = 10;

const todoSchema = Type.Object({
	todos: Type.Array(
		Type.Object({
			content: Type.String({ description: "The task, as a short imperative phrase" }),
			status: Type.Unsafe<Status>({ type: "string", enum: STATUSES }),
		}),
		{ description: "The complete list, in order. It replaces the previous one." },
	),
});

const TODO_DESCRIPTION = `Track the steps of the current task in a list the user sees live. Each call replaces the whole list, so send every item, including finished ones.
Use it for work with 3 or more distinct steps, or when the user gives several tasks. Skip it for single, trivial or purely conversational requests.
Mark an item in_progress before starting it (one at a time) and completed as soon as it is done and verified, not in batches. Leave blocked or failed work unfinished. Add steps you discover, and drop ones that no longer apply.`;

/** One printable line: model text must not break the layout or send escape sequences to the terminal. */
const oneLine = (text: unknown) =>
	String(text ?? "")
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
		.trim();

const doneCount = (todos: Todo[]) => todos.filter((t) => t.status === "completed").length;

/** The list as last written on the current branch. */
export function todosFromBranch(entries: any[]): Todo[] {
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = entries[i]?.type === "message" ? entries[i].message : undefined;
		if (message?.role === "toolResult" && message.toolName === "todo" && !message.isError && Array.isArray(message.details?.todos)) {
			return message.details.todos;
		}
	}
	return [];
}

/**
 * Whether the list belongs to earlier work: a prompt followed it after the agent had finished an
 * answer. Steering, and prompts after an interrupted or failed answer, continue the same work.
 */
export function todosAreOld(entries: any[]): boolean {
	let prompt = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = entries[i]?.type === "message" ? entries[i].message : undefined;
		if (message?.role === "user") prompt = true;
		else if (message?.role === "assistant") {
			if (prompt && message.stopReason === "stop") return true;
			prompt = false;
		} else if (message?.role === "toolResult") {
			if (message.toolName === "todo" && !message.isError) return false;
			prompt = false;
		}
	}
	return false;
}

type Paint = { fg(color: any, text: string): string; strikethrough?(text: string): string };

function todoLine(todo: Todo, theme: Paint): string {
	const text = oneLine(todo.content);
	const mark = MARKS[todo.status] ?? MARKS.pending;
	if (todo.status === "completed") return theme.fg("dim", `${mark} ${theme.strikethrough?.(text) ?? text}`);
	if (todo.status === "in_progress") return `${theme.fg("accent", mark)} ${theme.fg("text", text)}`;
	return theme.fg("muted", `${mark} ${text}`);
}

/**
 * At most WIDGET_LINES lines: a header and the items. A long list keeps the items in progress, then
 * the next pending ones, then the latest finished ones, in list order, and counts the rest.
 */
export function widgetLines(todos: Todo[], width: number, theme: Paint): string[] {
	const header = theme.fg("muted", `Todos ${doneCount(todos)}/${todos.length}`);
	let shown = todos;
	if (todos.length > WIDGET_LINES - 1) {
		const room = WIDGET_LINES - 2;
		const current = todos.filter((t) => t.status === "in_progress");
		const open = [...current, ...todos.filter((t) => t.status !== "completed" && t.status !== "in_progress")].slice(0, room);
		const spare = room - open.length;
		const finished = spare > 0 ? todos.filter((t) => t.status === "completed").slice(-spare) : [];
		const keep = new Set([...open, ...finished]);
		shown = todos.filter((t) => keep.has(t));
	}
	const lines = [header, ...shown.map((t) => `  ${todoLine(t, theme)}`)];
	if (shown.length < todos.length) lines.push(theme.fg("dim", `  … ${todos.length - shown.length} more (/todos)`));
	return lines.map((line) => truncateToWidth(` ${line}`, width));
}

function showWidget(ctx: ExtensionContext, todos: Todo[]): void {
	if (todos.length === 0 || doneCount(todos) === todos.length) {
		ctx.ui.setWidget("oppi-todos", undefined);
		return;
	}
	// a component, not string[]: lines are truncated to the width instead of wrapping
	ctx.ui.setWidget("oppi-todos", (_tui, theme) => ({ render: (width: number) => widgetLines(todos, width, theme), invalidate() {} }));
}

// ---------------------------------------------------------------------------------------------
// /init
// ---------------------------------------------------------------------------------------------

/**
 * Pi loads one context file per directory, the first of: AGENTS.override.md, AGENTS.md, AGENTS.MD,
 * CLAUDE.md, CLAUDE.MD. So a new AGENTS.md hides CLAUDE.md, and an override hides AGENTS.md.
 */
export function initPrompt(files: string[], extra = ""): string {
	const target = !files.includes("AGENTS.md") && files.includes("AGENTS.MD") ? "AGENTS.MD" : "AGENTS.md";
	const claude = files.find((f) => f === "CLAUDE.md" || f === "CLAUDE.MD");
	const parts = [
		`Explore this repository and ${files.includes(target) ? `improve the existing ${target}` : `write ${target}`} in the current directory. It is loaded into every future session as instructions for coding agents.`,
		`Read the README, manifests, build and CI configuration and a representative part of the source. Also check for other agent rules (.cursorrules, .cursor/rules/, .github/copilot-instructions.md) and keep what still applies.`,
		`Include only what an agent could not quickly work out itself: the exact commands to build, lint and test (including a single test), how the code is organized, conventions that differ from the usual, and pitfalls. Verify commands against the files. Keep it concise (aim for under 60 lines), with no generic advice.`,
	];
	if (files.includes(target)) parts.push(`Preserve the existing instructions in ${target}; fix only what is wrong or outdated, and add what is missing.`);
	if (claude)
		parts.push(
			`${claude} exists. Pi reads only one context file per directory and ${target} takes precedence over ${claude}, so carry its instructions (and any files it imports with @path) into ${target}. Do not edit or delete ${claude}.`,
		);
	if (files.includes("AGENTS.override.md"))
		parts.push(`AGENTS.override.md exists and Pi loads it instead of ${target}. Do not edit it; tell the user that ${target} has no effect in this directory while it exists.`);
	if (extra.trim()) parts.push(`The user adds: ${extra.trim()}`);
	parts.push("When you are done, summarize what changed and tell the user to run /reload so it takes effect.");
	return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// /commit and /review
// ---------------------------------------------------------------------------------------------

const TEMPLATES = ["commit", "review"].map((name) => ({ name, path: fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)) }));

/** The command that expands to `text`, given a template's file content with one all-arguments placeholder. */
export function typedCommand(text: string, name: string, template: string): string | undefined {
	const body = template.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
	const hole = body.match(/\$\{@:-([^}]*)\}|\$ARGUMENTS/);
	if (hole?.index === undefined) return undefined;
	const before = body.slice(0, hole.index).trimEnd();
	const after = body.slice(hole.index + hole[0].length);
	if (text.length < before.length + after.length || !text.startsWith(before) || !text.endsWith(after)) return undefined;
	const args = text.slice(before.length, text.length - after.length).trim();
	return args && args !== hole[1] ? `/${name} ${args}` : `/${name}`;
}

let templates: { name: string; text: string }[] | undefined;
/** A prompt as it was typed, where it is one that /commit or /review expanded to. For display only. */
export function asTyped(text: string): string {
	templates ??= TEMPLATES.filter((t) => existsSync(t.path)).map((t) => ({ name: t.name, text: readFileSync(t.path, "utf-8") }));
	for (const t of templates) {
		const typed = typedCommand(text, t.name, t.text);
		if (typed) return typed;
	}
	return text;
}

// ---------------------------------------------------------------------------------------------
// Turn-finished notification
// ---------------------------------------------------------------------------------------------

const NOTIFY_AFTER_MS = 10_000;

/** BEL, preceded by the desktop-notification sequence of the terminal, if it is one we know. */
export function notification(env: NodeJS.ProcessEnv, message: string): string {
	const program = env.TERM_PROGRAM ?? "";
	const term = env.TERM ?? "";
	let osc = "";
	if (env.KITTY_WINDOW_ID || term === "xterm-kitty") osc = `\x1b]99;;${message}\x1b\\`;
	// LC_TERMINAL and the *_DIR/*_PANE variables survive tmux, which replaces TERM_PROGRAM
	else if (program === "iTerm.app" || env.LC_TERMINAL === "iTerm2") osc = `\x1b]9;${message}\x07`;
	else if (
		program === "ghostty" ||
		program === "WezTerm" ||
		program === "WarpTerminal" ||
		term === "foot" ||
		term === "foot-extra" ||
		env.GHOSTTY_RESOURCES_DIR ||
		env.WEZTERM_PANE ||
		term === "xterm-ghostty" ||
		term.startsWith("rxvt-unicode")
	)
		osc = `\x1b]777;notify;oppi;${message}\x07`;
	// tmux drops unknown sequences unless they are wrapped for passthrough (needs allow-passthrough on)
	if (osc && env.TMUX) osc = `\x1bPtmux;${osc.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
	return `${osc}\x07`;
}

/**
 * notify-send is for a local graphical session whose terminal has no notification sequence of its
 * own (GNOME Terminal, Konsole, Alacritty, ...). Over SSH it would pop up on the wrong machine.
 */
export function useNotifySend(env: NodeJS.ProcessEnv): boolean {
	if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
	if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
	return notification(env, "") === "\x07";
}

/** Ring the terminal and raise a desktop notification. */
export function notify(env: NodeJS.ProcessEnv, message: string, write: (data: string) => void, run = execFile): void {
	write(notification(env, message));
	if (!useNotifySend(env)) return;
	try {
		// no shell; a missing notify-send or notification daemon is not worth reporting
		run("notify-send", ["--app-name=oppi", "oppi", message], { env, timeout: 5000 }, () => {});
	} catch {}
}

export function shouldNotify(env: NodeJS.ProcessEnv, aborted: boolean, elapsedMs: number): boolean {
	return env.OPPI_NOTIFY !== "0" && !aborted && elapsedMs > NOTIFY_AFTER_MS;
}

// ---------------------------------------------------------------------------------------------

export default function oppiUi(pi: ExtensionAPI) {
	let tui = false;
	let todos: Todo[] = [];
	let runStarted: number | undefined;

	const restore = (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch();
		todos = todosFromBranch(branch);
		showWidget(ctx, todosAreOld(branch) ? [] : todos);
	};

	function register() {
		pi.registerTool({
			name: "todo",
			label: "todo",
			description: TODO_DESCRIPTION,
			promptSnippet: "Track multi-step work in a task list the user sees",
			parameters: todoSchema,
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const next: Todo[] = params.todos.map((t) => ({ content: oneLine(t.content), status: t.status }));
				if (next.some((t) => !t.content)) throw new Error("todo: every item needs non-empty content.");
				todos = next;
				showWidget(ctx, todos);
				const done = doneCount(todos);
				const text = todos.length === 0 ? "Todo list cleared." : done === todos.length ? `All ${done} todos completed.` : `Todo list updated: ${done}/${todos.length} completed.`;
				return { content: [{ type: "text", text }], details: { todos } };
			},
			renderCall(args, theme) {
				const n = Array.isArray(args?.todos) ? args.todos.length : 0;
				return new Text(`${theme.fg("toolTitle", theme.bold("todo"))} ${theme.fg("muted", `${n} item${n === 1 ? "" : "s"}`)}`, 0, 0);
			},
			renderResult(result, { expanded }, theme) {
				const list = (result.details as { todos?: Todo[] } | undefined)?.todos;
				if (!list) {
					const block = result.content[0];
					return new Text(theme.fg("error", block?.type === "text" ? block.text : ""), 0, 0);
				}
				if (expanded) return new Text(list.map((t) => todoLine(t, theme)).join("\n"), 0, 0);
				const current = list.find((t) => t.status === "in_progress");
				const summary = theme.fg("muted", list.length ? `${doneCount(list)}/${list.length} done` : "cleared");
				return new Text(current ? `${summary}  ${todoLine(current, theme)}` : summary, 0, 0);
			},
		});

		pi.registerCommand("todos", {
			description: "Show the todo list",
			handler: async (_args, ctx) => {
				const theme = ctx.ui.theme;
				ctx.ui.notify(todos.length ? [`Todos ${doneCount(todos)}/${todos.length}`, ...todos.map((t) => todoLine(t, theme))].join("\n") : "No todos.", "info");
			},
		});

		pi.registerCommand("init", {
			description: "Write or improve AGENTS.md for this repository",
			handler: async (args, ctx) => {
				const files = existsSync(ctx.cwd) ? readdirSync(ctx.cwd) : [];
				ctx.ui.notify("Writing AGENTS.md. Run /reload when it finishes to load it.", "info");
				pi.sendUserMessage(initPrompt(files, args), ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			},
		});
	}

	// Display only: the session and the model keep the expanded prompt. Not in register(), because Pi
	// redraws the transcript on /reload before session_start.
	pi.registerMarkdownTransformer((markdown, { messageType }) => (messageType === "user" ? asTyped(markdown) : markdown));

	pi.on("session_start", (_event, ctx) => {
		tui = ctx.mode === "tui";
		if (!tui) return;
		register();
		restore(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (tui) restore(ctx);
	});
	// Not --prompt-template or pi.prompts: those would also expand a task that starts with /commit in
	// --print runs. Pi asks after session_start. A command of the user's own with the same name wins.
	pi.on("resources_discover", () => {
		if (!tui) return;
		const taken = new Set(pi.getCommands().map((c) => c.name));
		return { promptPaths: TEMPLATES.filter((t) => !taken.has(t.name) && existsSync(t.path)).map((t) => t.path) };
	});
	pi.on("message_start", (event, ctx) => {
		if (!tui || event.message.role !== "user") return;
		if (todosAreOld([...ctx.sessionManager.getBranch(), { type: "message", message: event.message }])) showWidget(ctx, []);
	});
	// agent_start fires again for retries and queued follow-ups: keep the first
	pi.on("agent_start", () => {
		runStarted ??= Date.now();
	});
	pi.on("agent_settled", (event) => {
		const started = runStarted;
		runStarted = undefined;
		if (!tui || started === undefined || !process.stdout.isTTY) return;
		if (shouldNotify(process.env, event.aborted, Date.now() - started)) notify(process.env, "Ready for input", (data) => process.stdout.write(data));
	});
}
