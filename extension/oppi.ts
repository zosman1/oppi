/**
 * oppi: Pi with tools and a prompt rebuilt from the Harness Leaderboard trajectory findings.
 *
 * Load with `pi --extension oppi.ts` (or the `oppi` launcher). One self-contained file, so a harness
 * runner only has to upload it. It replaces Pi's four default tools and its system prompt:
 *
 *   bash   default timeout, stated in the tool description and in the result; on timeout only the
 *          foreground command is stopped, background jobs (`cmd &`, nohup, setsid, daemons) keep
 *          running; output goes to a file, so a chatty background job can neither block the call nor
 *          die of SIGPIPE; long output keeps 1/3 head + 2/3 tail, cut on line boundaries, with the
 *          full output saved and a `sed -n` hint; carriage-return progress bars are collapsed. Esc and
 *          session shutdown stop the foreground the same way. Honors Pi's shellPath and
 *          shellCommandPrefix settings; in the TUI the output streams live. A command that writes more
 *          than OPPI_MAX_LOG_BYTES is stopped. The log is kept while background jobs write to it.
 *   read   Pi's read, but an image result names its file; end_line is accepted; a PDF is read as its
 *          text (with pdftotext); pipes and devices are refused.
 *   edit   Pi's multi-edit, but the result shows the changed lines (no bare "success"), and files
 *          that are not UTF-8 text are refused instead of being rewritten.
 *   write  Pi's write, but the result says what was written.
 *          edit and write change files in place, and a full disk leaves the old content. Line endings
 *          outside an edit are left as they are.
 *          Calls of one turn run in parallel; read and bash wait for writes and edits issued before them.
 *   all    what the TUI draws has no terminal control sequences in it.
 *          Common argument aliases (file_path, cmd, old_string, ...) are accepted; anything else
 *          fails with Pi's validation error, which names the expected parameter.
 *
 * The prompt keeps --system-prompt, --append-system-prompt, context files, skills and other
 * extensions' tools; with a user present (TUI, RPC) it asks them instead of assuming no one answers.
 *
 * Settings (environment): OPPI_BASH_TIMEOUT (seconds, default 300), OPPI_MAX_OUTPUT_CHARS (default
 * 12000), OPPI_OUTPUT_DIR (default /tmp/oppi-output; logs there are removed after a week),
 * OPPI_MAX_LOG_BYTES (default 1 GB, less if the disk has less room).
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	read,
	readFileSync,
	readlinkSync,
	readSync,
	readdirSync,
	realpathSync,
	renameSync,
	statfsSync,
	statSync,
	type Stats,
	truncateSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { access, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	detectSupportedImageMimeTypeFromFile,
	formatSkillsForPrompt,
	getShellConfig,
	SettingsManager,
	truncateTail,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const readAsync = promisify(read);

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", 12_000);
const WIN = process.platform === "win32";
const OUTPUT_DIR = process.env.OPPI_OUTPUT_DIR || (WIN ? join(tmpdir(), "oppi-output") : "/tmp/oppi-output");
const KILL_GRACE_MS = 2_000;
const SHELL_EXIT_MS = 300;
/** How long to watch for processes to end after they were killed or lost what they depend on. */
const SETTLE_MS = 200;
const HOLDER_GRACE_MS = 100;
const LIVE_UPDATE_MS = 100;
/** A command whose output passes this is stopped; one that writes less than SMALL_LOG_BYTES never is. */
const MAX_LOG_BYTES = num("OPPI_MAX_LOG_BYTES", 1e9);
const SMALL_LOG_BYTES = 16 * 1024 * 1024;
/** What is kept of the output of such a command. */
const CAPPED_KEEP_BYTES = 64 * 1024 * 1024;
const LOG_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** Logs up to this size are read whole; larger ones are streamed, keeping only their ends. */
const WHOLE_READ_BYTES = 4 * 1024 * 1024;
const MAX_LISTED_JOBS = 8;
const EDIT_SNIPPET_CHARS = 3_000;
const PDF_MAX_BYTES = 64 * 1024 * 1024;
const PDF_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------------------------

const CORE = ["bash", "read", "edit", "write"];
const HEADLESS =
	"You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.";
const INTERACTIVE = "You are oppi, a coding agent working in a terminal with a user who reads your replies and can answer.";
const INTERACTIVE_RULES = `Working with the user:
- Answer a question without changing files; change them only when a change is wanted.
- Finish clear tasks without checking in. If readings of a request would lead to materially different work and the files can't settle it, ask one short question and stop.
- Confirm before anything destructive, hard to undo or visible outside this project: deleting or overwriting work you did not create, discarding uncommitted changes, rewriting history, publishing, changing shared or remote data, system-wide installs. Commit or push only when asked.
- Read the surrounding code first and follow the repository's conventions and libraries. Do what was asked; mention other problems instead of fixing them.
- On longer work, say in one line what you are about to do before doing it.
- Verify by running tests or the code. Report what actually happened, including failures, skipped steps and anything unverified, and any process you left running.
- Be brief and direct. Refer to code as path:line.`;

/** `o` is Pi's systemPromptOptions; `interactive` is true when a user can answer; `tools` are the active ones if not o's. */
export function systemPrompt(cwd: string, o: any = {}, interactive = false, tools?: string[]): string {
	const active: string[] = (tools ?? o.selectedTools ?? CORE).filter((n: string) => !(o.hiddenTools ?? []).includes(n));
	const has = (n: string) => active.includes(n);
	const extra = active.filter((n) => !CORE.includes(n));
	const names = [...CORE.filter(has), ...extra];
	const lines = [
		has("bash") &&
			`- bash: each call runs in a fresh shell in ${cwd} (cd does not carry over). A command is stopped after ${DEFAULT_TIMEOUT_S}s unless you pass a larger timeout (seconds). Output over ${MAX_OUTPUT_CHARS} chars keeps its start and end; the full output is saved to a file.
- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.`,
		has("read") && "- read: view a file (offset/limit for long ones) or an image.",
		has("edit") && "- edit: exact-text replacements in one file; put several changes to a file in one call.",
		has("write") && "- write: create or overwrite a file.",
		...extra.map((n) => o.toolSnippets?.[n] && `- ${n}: ${o.toolSnippets[n]}`),
	].filter(Boolean);
	const guidelines = [
		...new Set<string>(
			[...extra.flatMap((n) => o.toolGuidelines?.[n] ?? []), ...(o.promptGuidelines ?? [])].map((g: string) => g.trim()).filter(Boolean),
		),
	];

	const parts: string[] = o.customPrompt
		? [o.customPrompt]
		: [
				interactive ? INTERACTIVE : HEADLESS,
				`Tools: ${names.join(", ") || "none"}.${lines.length ? `\n${lines.join("\n")}` : ""}`,
				...(guidelines.length ? [guidelines.map((g) => `- ${g}`).join("\n")] : []),
				...(interactive ? [INTERACTIVE_RULES] : []),
				"Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.",
			];
	if (o.appendSystemPrompt) parts.push(o.appendSystemPrompt);
	for (const file of o.contextFiles ?? []) parts.push(`Instructions from ${file.path}:\n${file.content}`);
	const reader = has("read") ? "read" : has("bash") ? "bash" : undefined;
	const skills = reader && o.skills?.length ? formatSkillsForPrompt(o.skills, reader).trim() : "";
	if (skills) parts.push(skills);
	// sections other extensions add (e.g. <mcp_servers>), tagged as Pi tags them
	for (const [name, content] of Object.entries(o.sections ?? {})) if (content) parts.push(`<${name}>\n${content}\n</${name}>`);
	// As Pi does from 1.9.1 on: without it Qwen4 skips its reasoning on many agent turns.
	if (o.model) parts.push(`You are powered by the model ${o.model.name} (${o.model.name === o.model.id ? "" : `id: ${o.model.id}, `}provider: ${o.model.provider}).`);
	parts.push(`Working directory: ${cwd}`);
	return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };
const EDIT_ALIASES = { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" };

function bashArgs(args: unknown): any {
	const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as any;
	if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
	return out;
}

/** `end_line` (last line, inclusive; -1 means to the end) becomes `limit`. */
function readArgs(args: unknown): any {
	const out = alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit", endLine: "end_line" }) as any;
	if (!out || typeof out !== "object" || !("end_line" in out)) return out;
	const end = out.end_line == null || out.end_line === "" ? -1 : Number(out.end_line);
	delete out.end_line;
	if (out.limit == null && Number.isFinite(end) && end !== -1) {
		const start = Math.max(1, Number(out.offset) || 1);
		if (end < start) throw new Error(`read: end_line (${end}) is before the first line to read (${start}).`);
		out.limit = Math.floor(end) - start + 1;
	}
	return out;
}

function editArgs(args: unknown): any {
	const out = alias(alias(args, PATH_ALIASES), EDIT_ALIASES) as any;
	if (Array.isArray(out?.edits)) out.edits = out.edits.map((e: unknown) => alias(e, EDIT_ALIASES));
	return out;
}

const writeArgs = (args: unknown): any => alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" });

/**
 * For drawing only: control characters become visible symbols, so that a command or path can't retitle
 * the terminal, write its clipboard or draw a fake prompt, and is seen to try. So do characters that
 * reorder text.
 */
const showControls = (text: string) =>
	text
		.replace(/\r\n/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f]/g, (c) => String.fromCharCode(0x2400 + c.charCodeAt(0)))
		.replace(/\x7f/g, "\u2421")
		.replace(/[\x80-\x9f\u202a-\u202e\u2066-\u2069]/g, "\ufffd");

/** For drawing only: output without its escape sequences (colours too, as in Pi) and other control characters. */
const dropControls = (text: string) =>
	showControls(
		text
			.replace(/(?:\x1b[\]PX^_]|[\x9d\x90\x98\x9e\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c|(?=[\x1b\n])|$)/g, "") // OSC, DCS, SOS, PM, APC
			.replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]?/g, "") // CSI
			.replace(/\x1b[\x20-\x2f]*[\x30-\x7e]?/g, "")
			.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""),
	);

/** Apply `clean` to all strings in `value`. */
function cleaned(value: any, clean: (text: string) => string): any {
	if (typeof value === "string") return clean(value);
	if (Array.isArray(value)) return value.map((v) => cleaned(v, clean));
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
	return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), cleaned(v, clean)]));
}

/** Pi's TUI renderers get the raw arguments the model sent, so give them the aliased names too, and nothing that controls the terminal. */
function renderers(base: any, normalize: (args: unknown) => unknown) {
	const view = (args: unknown) => {
		let seen: any = args;
		try {
			seen = normalize(args);
		} catch {}
		if (!seen || typeof seen !== "object") return cleaned(seen, showControls);
		// Pi applies `edits` to the file for its preview, so they stay as they are; it is the preview that is drawn
		const { edits, ...drawn } = seen;
		const out = cleaned(drawn, showControls);
		if (typeof out.path === "string") out.path = out.path.replace(/\n/g, "\u240a");
		return edits === undefined ? out : { ...out, edits };
	};
	const cleanPreview = (component: any) => {
		if (!component || !("preview" in component) || Object.getOwnPropertyDescriptor(component, "preview")?.get) return component;
		let preview = cleaned(component.preview, showControls);
		Object.defineProperty(component, "preview", { configurable: true, enumerable: true, get: () => preview, set: (value) => (preview = cleaned(value, showControls)) });
		return component;
	};
	const out: Record<string, unknown> = {};
	if (base.renderCall)
		out.renderCall = (args: unknown, theme: unknown, context: any) => {
			const seen = view(args);
			return cleanPreview(base.renderCall(seen, theme, { ...context, args: seen }));
		};
	if (base.renderResult)
		out.renderResult = (result: any, options: unknown, theme: unknown, context: any) => {
			const content = result?.content?.map((block: any) => (block?.type === "text" ? { ...block, text: dropControls(block.text ?? "") } : block));
			return base.renderResult({ ...result, content, details: cleaned(result?.details, showControls) }, options, theme, { ...context, args: view(context.args) });
		};
	return out;
}

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The first `end` chars of `text`, one fewer if that would split a surrogate pair. */
const cutHead = (text: string, end: number) =>
	text.slice(0, isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end)) ? end - 1 : end);

/** A text of `length` chars and `lines` lines, of which at least the first and last `limit` chars are at hand. */
interface Ends {
	head: string;
	tail: string;
	length: number;
	lines: number;
}

function cutMiddle({ head: start, tail: end, length, lines: totalLines }: Ends, limit: number, fullPath?: string): string {
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = start.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	const from = end.length - tailBudget; // positions in `end`
	let tailStart = end.indexOf("\n", from);
	if (tailStart === -1 || tailStart - from > tailBudget / 2) tailStart = from;
	else tailStart += 1;
	if (isLowSurrogate(end.charCodeAt(tailStart)) && isHighSurrogate(end.charCodeAt(tailStart - 1))) tailStart += 1;
	const head = cutHead(start, headEnd);
	const tail = end.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : end[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = length - head.length - tail.length;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return head + marker + tail;
}

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	return { text: cutMiddle({ head: text, tail: text, length: text.length, lines: countLines(text) }, limit, fullPath), truncated: true };
}

/** Accumulates a text of any size, holding only its first and last `keep` chars. */
class TextEnds {
	head = "";
	tail = "";
	length = 0;
	keep: number;
	constructor(keep: number) {
		this.keep = keep;
	}
	add(text: string) {
		if (this.head.length < this.keep) this.head += text.slice(0, this.keep - this.head.length);
		this.tail = text.length >= this.keep ? text.slice(-this.keep) : (this.tail + text).slice(-this.keep);
		this.length += text.length;
	}
	append(other: TextEnds) {
		if (other.length <= other.keep) return this.add(other.head);
		if (this.head.length < this.keep) this.head += other.head.slice(0, this.keep - this.head.length);
		this.tail = other.tail;
		this.length += other.length;
	}
}

/** The first `size` bytes of an open file, decoded and with carriage returns collapsed, without holding them all. */
async function scanFile(fd: number, size: number, keep: number): Promise<Ends> {
	const all = new TextEnds(keep);
	let newlines = 0;
	// The current line: what follows its last "\r", and the last non-empty part before that.
	let part = new TextEnds(keep);
	let shown = new TextEnds(keep);
	const addToLine = (text: string) => {
		let at = 0;
		for (let cr = text.indexOf("\r"); cr !== -1; cr = text.indexOf("\r", at)) {
			part.add(text.slice(at, cr));
			if (part.length > 0) {
				shown = part;
				part = new TextEnds(keep);
			}
			at = cr + 1;
		}
		part.add(text.slice(at));
	};
	const endLine = () => {
		all.append(part.length > 0 ? part : shown);
		part = new TextEnds(keep);
		shown = new TextEnds(keep);
	};
	const feed = (text: string) => {
		let at = 0;
		let cr = text.indexOf("\r"); // the next one at or after `at`
		for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", at)) {
			addToLine(text.slice(at, nl));
			endLine();
			all.add("\n");
			at = nl + 1;
			// whole lines without carriage returns go over in one piece
			if (cr !== -1 && cr < at) cr = text.indexOf("\r", at);
			const last = cr === -1 ? text.lastIndexOf("\n") : text.lastIndexOf("\n", cr);
			if (last >= at) {
				all.add(text.slice(at, last + 1));
				at = last + 1;
			}
		}
		addToLine(text.slice(at));
	};
	const decoder = new StringDecoder("utf8");
	const buffer = Buffer.alloc(1 << 18);
	for (let offset = 0; offset < size; ) {
		const { bytesRead } = await readAsync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
		if (bytesRead <= 0) break;
		offset += bytesRead;
		for (let i = 0; i < bytesRead; i++) if (buffer[i] === 10) newlines++;
		feed(decoder.write(buffer.subarray(0, bytesRead)));
	}
	feed(decoder.end());
	endLine();
	const lines = all.length === 0 ? 0 : newlines + 1 - (all.tail.endsWith("\n") ? 1 : 0);
	return { head: all.head, tail: all.tail, length: all.length, lines };
}

function readRange(fd: number, start: number, size: number): Buffer {
	const buffer = Buffer.alloc(size);
	let offset = 0;
	while (offset < size) {
		const n = readSync(fd, buffer, offset, size - offset, start + offset);
		if (n <= 0) break;
		offset += n;
	}
	return buffer.subarray(0, offset);
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

const signal = (pid: number, sig: NodeJS.Signals): boolean => {
	try {
		process.kill(pid, sig);
		return true;
	} catch {
		return false;
	}
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(done: () => boolean, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done() && Date.now() < deadline) await sleep(20);
}

interface Proc {
	pid: number;
	name: string;
	ppid: number;
	group: number;
	session: number;
	state: string;
	start: number; // start time: tells a process from a later one with the same pid
	endSignal: number; // of a zombie: the signal that killed it (0: it exited)
}

const HAS_PROC = !WIN && existsSync("/proc/self/stat");

function readProc(pid: number): Proc | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		const f = stat.slice(end + 2).split(" "); // state ppid pgrp ...
		return {
			pid,
			name: stat.slice(stat.indexOf("(") + 1, end),
			ppid: Number(f[1]),
			group: Number(f[2]),
			session: Number(f[3]),
			state: f[0],
			start: Number(f[19]),
			endSignal: Number(f[49]) & 0x7f,
		};
	} catch {
		return undefined;
	}
}

function allProcs(): Proc[] {
	const procs: Proc[] = [];
	for (const name of readdirSync("/proc")) {
		const p = /^\d+$/.test(name) ? readProc(Number(name)) : undefined;
		if (p) procs.push(p);
	}
	return procs;
}

/** The process as it is now, unless it is gone and its pid is another's. */
const current = (p: Proc) => {
	const now = readProc(p.pid);
	return now?.start === p.start ? now : undefined;
};
const isAlive = (p: Proc) => {
	const state = current(p)?.state;
	return state !== undefined && state !== "Z" && state !== "X";
};
/** Signal `p`, not a later process with its pid. False if it may not be signalled. */
const send = (p: Proc, sig: NodeJS.Signals) => !isAlive(p) || signal(p.pid, sig) || !isAlive(p);

const linkOf = (pid: number, name: string) => {
	try {
		return readlinkSync(`/proc/${pid}/${name}`);
	} catch {
		return undefined; // gone, closed or not ours
	}
};

const textOf = (pid: number, name: string) => {
	try {
		return readFileSync(`/proc/${pid}/${name}`, "utf8");
	} catch {
		return "";
	}
};

function isShell(pid: number, shell = "bash"): boolean {
	const exe = basename((linkOf(pid, "exe") ?? "").replace(/ \(deleted\)$/, ""));
	if (exe === "busybox") return /^-?(a|ba)?sh$/.test(basename(textOf(pid, "cmdline").split("\0")[0]));
	return exe !== "" && (exe === basename(shell) || /^(ba|da|z|k|mk|a)?sh$/.test(exe));
}

/** What a process does on SIGINT, and whether it ignores both SIGINT and SIGQUIT as `&` jobs do from the start. */
function onInterrupt(pid: number) {
	const status = textOf(pid, "status");
	const mask = (name: string) => BigInt(`0x${new RegExp(`${name}:\\s*([0-9a-f]+)`).exec(status)?.[1] ?? "0"}`);
	const ignored = mask("SigIgn");
	return { ignores: (ignored & 2n) !== 0n, catches: (mask("SigCgt") & 2n) !== 0n, ignoresBoth: (ignored & 6n) === 6n };
}

/** What a process has as stdin; for /dev/null also whether it is open read-only. */
function stdinOf(pid: number): string | undefined {
	const target = linkOf(pid, "fd/0");
	if (target !== "/dev/null") return target;
	const flags = /flags:\s*(\d+)/.exec(textOf(pid, "fdinfo/0"))?.[1];
	return flags === undefined ? undefined : (Number.parseInt(flags, 8) & 3) === 0 ? NULL_READ_ONLY : target;
}
const NULL_READ_ONLY = "/dev/null (read-only)";

/** The text a shell runs: its -c argument or its script. */
function shellText(pid: number): string {
	const args = textOf(pid, "cmdline").split("\0").slice(1);
	const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
	if (c !== -1) return args[c + 1] ?? "";
	const script = args.find((a) => a && !a.startsWith("-"));
	try {
		const file = script && resolve(linkOf(pid, "cwd") ?? "/", script);
		return file && statSync(file).isFile() && statSync(file).size < 1 << 20 ? readFileSync(file, "utf8") : "";
	} catch {
		return "";
	}
}

/** Whether the shell text runs `p` with `&` at its end; undefined if the text doesn't tell. */
function isStartedWithAmpersand(text: string, p: Proc): boolean | undefined {
	const plain = (s: string) => s.replace(/['"\\]/g, "");
	const [program, ...args] = textOf(p.pid, "cmdline").split("\0").filter(Boolean).map(plain);
	if (!program) return undefined;
	const exact = new Set<boolean>();
	const possible = new Set<boolean>(); // where what is missing may come from a variable, as in a loop
	// statements up to ; && || & or a newline, with quoted text and redirections (>&, &>) kept whole
	if (text.length > 100_000) return undefined; // the expression's stack is limited
	for (const [, statement, end] of text.matchAll(/((?:'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]|[<>]&|&>|[^;&|\n'"\\]|\|(?!\|))+)(&&|\|\||[;&\n]|$)/g)) {
		const words = plain(statement);
		if (!words.includes(basename(program))) continue;
		const ends = args.every((word) => words.includes(word)) ? exact : words.includes("$") ? possible : undefined;
		ends?.add(end === "&" || /^\s*coproc\s/.test(statement));
	}
	const ends = exact.size ? exact : possible;
	return ends.size === 1 ? ends.has(true) : undefined;
}

/** system() makes its caller ignore SIGINT and SIGQUIT, but not the command it runs. (A shell that ignores them was told to.) */
const isInSystemCall = (p: Proc) => !isShell(p.pid) && allProcs().some((c) => c.ppid === p.pid && c.state !== "Z" && !onInterrupt(c.pid).ignores);

/**
 * The job a shell started last: the newest of its live children and those joined to it by pipes. A
 * shell runs one foreground job at a time and starts nothing else meanwhile, so all its other jobs
 * are in the background.
 */
function newestJob(children: Proc[]): Set<Proc> {
	const pipes = new Map(children.map((p) => [p, [0, 1, 2].map((fd) => linkOf(p.pid, `fd/${fd}`)).filter((l) => l?.startsWith("pipe:"))]));
	const newest = children.reduce((a, b) => (b.start > a.start || (b.start === a.start && b.pid > a.pid) ? b : a));
	const job = new Set([newest]);
	for (const member of job) for (const p of children) if (pipes.get(p)!.some((l) => pipes.get(member)!.includes(l))) job.add(p);
	return job;
}

/**
 * Whether `p`, a child of a shell, is a job the shell put in the background with `&`. `siblings` are
 * the shell's live children; `waiting` is false if the shell was seen blocked on something other than
 * a child, so that it has no foreground job.
 *
 * A non-interactive shell starts an `&` job with SIGINT and SIGQUIT ignored and, unless it is a
 * pipeline or redirected, stdin from /dev/null opened read-only. Neither mark is enough: node, Python
 * and Go programs set one or both signals anew, while programs waiting in system() (Python, Perl, awk)
 * ignore them in the foreground. oppi's own /dev/null is open for writing too, so the second mark shows.
 */
function isBackgroundJob(p: Proc, shell: Proc, siblings: Proc[], waiting: boolean): boolean {
	const own = onInterrupt(p.pid);
	const stdin = stdinOf(p.pid);
	const shellStdin = stdinOf(shell.pid);
	const nullMark = stdin === NULL_READ_ONLY && shellStdin !== undefined && shellStdin !== NULL_READ_ONLY;
	const inSystem = isInSystemCall(p);
	if (own.ignores && nullMark && !inSystem) return true;
	const job = newestJob(siblings);
	if (!waiting || !job.has(p)) {
		// not started with `&`: e.g. the head of a foreground pipeline whose middle has ended
		if (isStartedWithAmpersand(shellText(shell.pid), p)) return true;
		const untouched = !own.ignores && !own.catches && !nullMark && p.group === shell.group;
		return !untouched;
	}
	// The newest job is in the foreground, unless the shell is in `wait`. That can't be seen, but the text may tell.
	const text = shellText(shell.pid);
	const told = isStartedWithAmpersand(text, p);
	if (told !== undefined) return told;
	if (nullMark) return !/<\s*["']?\/dev\/null/.test(text);
	if (own.ignoresBoth) return !inSystem && (stdin === undefined || stdin !== shellStdin || job.size > 1);
	return [...job].some((other) => other !== p && onInterrupt(other.pid).ignoresBoth && !isInSystemCall(other));
}

interface Stopped {
	/** False if the command had already ended by itself. */
	stopped: boolean;
	/** What of the command could not be stopped (other users' processes). */
	stuck: Proc[];
	/** Processes the command started that are still running; undefined where that can't be seen. */
	jobs?: Proc[];
}

/**
 * Stops the foreground part of the command run by process `root`, leaving background jobs alone.
 * Foreground means: `root` and its descendants by parent pid (so processes that made their own process
 * group, as coreutils `timeout` does, are included), not counting background jobs and theirs, nor
 * processes that started their own session (setsid, daemons). A job that has already been detached
 * from the command is no descendant and is left alone.
 */
class Foreground {
	private readonly root: Proc | undefined;
	private readonly shell: string;
	private readonly command: string;
	private readonly found = new Map<number, Proc & { shell: boolean; waiting: boolean; denied: boolean }>();
	private readonly jobs = new Map<number, Proc>();

	constructor(root: number, shell: string, command: string) {
		this.root = readProc(root);
		this.command = command;
		this.shell = shell;
	}

	/**
	 * Freeze (SIGSTOP) the foreground from the top down. A process is looked for children only once it
	 * is seen stopped: it can then neither start another nor reap one, so the pids of its children stay
	 * theirs and none is missed.
	 */
	private freeze(): void {
		const add = (p: Proc) => {
			const waitsOn = textOf(p.pid, "wchan");
			const shell = isShell(p.pid, this.shell);
			this.found.set(p.pid, { ...(current(p) ?? p), shell, waiting: !shell || p.state !== "S" || /^0?$|wait|pipe_read/.test(waitsOn), denied: !send(p, "SIGSTOP") });
		};
		for (const p of this.found.values()) send(p, "SIGSTOP");
		if (this.root && !this.found.has(this.root.pid)) add(this.root);
		const deadline = Date.now() + 500;
		const patience = Date.now() + 100; // for processes in uninterruptible sleep, which can't start others either
		for (let settled = false; !settled && Date.now() < deadline; ) {
			settled = true;
			const procs = allProcs();
			const now = new Map(procs.map((p) => [p.pid, p]));
			for (const parent of [...this.found.values()]) {
				const seen = now.get(parent.pid);
				if (seen?.start !== parent.start || seen.state === "Z") continue;
				if (!parent.denied && !/[Tt]/.test(seen.state) && !(seen.state === "D" && Date.now() > patience)) {
					settled = false;
					continue;
				}
				const children = procs.filter((p) => p.ppid === parent.pid && p.state !== "Z");
				const inSession = children.filter((p) => p.session === this.root?.session);
				for (const p of children) {
					if (this.found.get(p.pid)?.start === p.start || this.jobs.get(p.pid)?.start === p.start) continue;
					const isJob = !inSession.includes(p) || (parent.shell ? isBackgroundJob(p, parent, inSession, parent.waiting) : this.isDetached(p, parent));
					if (isJob) this.jobs.set(p.pid, p);
					else {
						add(p);
						settled = false;
					}
				}
			}
		}
	}

	/** For children of other programs than shells. */
	private isDetached(p: Proc, parent: Proc): boolean {
		// in a process group of its own, which a program gives to what is to outlive it (coreutils timeout makes its own)
		if (p.group !== parent.group && current(p)?.name !== "timeout") return true;
		// bash may replace itself with its last command, which then has the jobs bash started as children
		const nullMark = stdinOf(p.pid) === NULL_READ_ONLY && stdinOf(parent.pid) !== NULL_READ_ONLY;
		if (nullMark && onInterrupt(p.pid).ignoresBoth) return true;
		if (parent.pid !== this.root?.pid) return false;
		// bash names each program it starts in `_`; other parents pass on their own. (So does a shell that a
		// program starts and that replaces itself, but its stdin is the program's.)
		const variable = (pid: number) => /(?:^|\0)_=([^\0]*)/.exec(textOf(pid, "environ"))?.[1];
		const own = variable(p.pid);
		const parents = variable(parent.pid);
		if (nullMark && own !== undefined && parents !== undefined && own !== parents) return true;
		return isStartedWithAmpersand(this.command, p) === true; // the same program twice
	}

	includes = (p: Proc) => this.found.get(p.pid)?.start === p.start;

	private running = () => [...this.found.values()].filter(isAlive);

	/** Kill the foreground at once, without waiting: for when this process is exiting. */
	kill(): void {
		this.freeze();
		for (const p of this.found.values()) send(p, "SIGKILL");
	}

	/**
	 * What was frozen and handles SIGINT gets it and a grace period. The shells stay frozen, so that none
	 * runs its next command when a child ends, and so does what ignores SIGINT: a program waiting in
	 * system() would go on to its next step. Then all is killed; but if everything the shells ran died of
	 * SIGINT they get it too (as with Ctrl-C, so their EXIT traps run).
	 */
	async stop(): Promise<Stopped> {
		if (!this.root || !isAlive(this.root)) return { stopped: false, stuck: [], jobs: [] };
		this.freeze();
		const programs = () => [...this.found.values()].filter((p) => !p.shell);
		// (coreutils timeout would pass the signal on to its process group, with the background jobs in it)
		const polite = programs().filter((p) => !onInterrupt(p.pid).ignores && current(p)?.name !== "timeout");
		for (const p of polite) send(p, "SIGINT");
		for (const p of polite) send(p, "SIGCONT");
		await waitUntil(() => !polite.some((p) => !p.denied && isAlive(p)), KILL_GRACE_MS);
		this.freeze();
		const interrupted = programs().every((p) => {
			const now = this.found.get(p.ppid)?.shell ? current(p) : undefined;
			return !this.found.get(p.ppid)?.shell || (now?.state === "Z" && now.endSignal === 2);
		});
		for (const p of programs()) send(p, "SIGKILL");
		if (interrupted) {
			const shells = [...this.found.values()].filter((p) => p.shell).reverse(); // innermost first
			for (const p of shells) {
				send(p, "SIGINT");
				send(p, "SIGCONT");
			}
			await waitUntil(() => !shells.some(isAlive), SHELL_EXIT_MS);
		}
		this.kill();
		await waitUntil(() => this.running().every((p) => p.denied), KILL_GRACE_MS);
		// Jobs that depended on the foreground (the reading end of a pipe) end with it.
		await waitUntil(() => this.survivors().length === 0, SETTLE_MS);
		return { stopped: true, stuck: this.running(), jobs: this.survivors() };
	}

	private survivors(): Proc[] {
		const session = allProcs().filter((p) => p.session === this.root!.session && p.state !== "Z");
		const detached = [...this.jobs.values()].filter((p) => p.session !== this.root!.session && isAlive(p));
		return [...session, ...detached].filter((p) => !this.includes(p));
	}
}

/** Without /proc (macOS, BSD) background jobs can't be told apart: SIGINT the group, then kill what is left of it. */
async function stopGroup(pgid: number, exited: () => boolean): Promise<Stopped> {
	signal(pgid, "SIGSTOP"); // the shell must not go on to its next command
	signal(-pgid, "SIGINT");
	const members = () => {
		const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });
		return (ps.stdout || "")
			.split("\n")
			.map((line) => line.trim().split(/\s+/))
			.filter(([pid, group, state]) => Number(group) === pgid && Number(pid) !== pgid && !state?.startsWith("Z"))
			.map(([pid]) => Number(pid));
	};
	await waitUntil(() => exited() || members().length === 0, KILL_GRACE_MS);
	signal(pgid, "SIGKILL");
	for (const pid of members()) signal(pid, "SIGKILL");
	return { stopped: true, stuck: [] };
}

const TASKKILL = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
/** Windows has no process groups or SIGINT: stop the whole tree, background jobs included. */
const killTree = (pid: number) =>
	new Promise<Stopped>((resolve) => {
		const done = () => resolve({ stopped: true, stuck: [] });
		spawn(TASKKILL, ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).once("error", done).once("exit", done);
	});

/** Pi's settings files; the project's one only if the project is trusted. */
const piSettings = (cwd: string, ctx: any) => SettingsManager.create(cwd, undefined, { projectTrusted: ctx?.isProjectTrusted?.() ?? false });

/** The shellPath setting if set; else on Windows what Pi finds (Git Bash, bash.exe on PATH), elsewhere bash on PATH. */
const shellConfig = (shellPath: string | undefined): { shell: string; args: string[]; commandTransport?: string } =>
	WIN || shellPath ? getShellConfig(shellPath) : { shell: "bash", args: ["-c"] };

// ---------------------------------------------------------------------------------------------
// Output files
// ---------------------------------------------------------------------------------------------

/** True if `dir` is (or could be created as) a real directory of ours that others can't write to. */
export function ownDirectory(dir: string): boolean {
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const info = lstatSync(dir);
		if (!info.isDirectory()) return false;
		if (WIN) return true;
		if (info.uid !== process.getuid!()) return false;
		if (info.mode & 0o022) chmodSync(dir, info.mode & 0o755);
		return true;
	} catch {
		return false;
	}
}

let privateDir: string | undefined;

/** Where command output goes. The default path is shared /tmp, where another user may have got there first. */
function outputDirectory(): string {
	if (process.env.OPPI_OUTPUT_DIR) {
		mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o700 });
		return OUTPUT_DIR;
	}
	if (ownDirectory(OUTPUT_DIR)) return OUTPUT_DIR;
	const perUser = join(tmpdir(), `oppi-output-${process.getuid?.() ?? "user"}`);
	if (ownDirectory(perUser)) return perUser;
	if (!privateDir || !ownDirectory(privateDir)) privateDir = mkdtempSync(join(tmpdir(), "oppi-output-"));
	return privateDir;
}

const isFull = (error: any) => error?.code === "ENOSPC" || error?.code === "EDQUOT";

const diskIsFull = (dir: string) => {
	try {
		return statfsSync(dir).bavail === 0;
	} catch {
		return false;
	}
};

const remove = (file: string) => {
	try {
		unlinkSync(file);
	} catch {}
};

/** Processes that have `file` open, of those started at `since` (clock ticks after boot) or later. */
function holdersOf(file: string, since = 0): Proc[] {
	if (!HAS_PROC) return [];
	const holds = (p: Proc) => {
		try {
			return readdirSync(`/proc/${p.pid}/fd`).some((fd) => linkOf(p.pid, `fd/${fd}`) === file);
		} catch {
			return false;
		}
	};
	return allProcs().filter((p) => p.pid !== process.pid && p.start >= since && p.state !== "Z" && holds(p));
}

const LOG_NAME = /^run-\d+-\d+(-[0-9a-f]{12})?(\.full)?\.log$/;

/** Remove logs of earlier runs that are ours, older than `maxAgeMs` and not in use. */
export function pruneLogs(dir: string, maxAgeMs = LOG_MAX_AGE_MS): void {
	try {
		for (const name of readdirSync(dir)) {
			if (!LOG_NAME.test(name)) continue;
			const file = join(dir, name);
			const info = lstatSync(file, { throwIfNoEntry: false });
			if (!info?.isFile() || (!WIN && info.uid !== process.getuid!()) || Date.now() - info.mtimeMs < maxAgeMs) continue;
			if (holdersOf(realpathSync(file)).length === 0) remove(file);
		}
	} catch {}
}

/**
 * The limit on logs must hold when oppi can't enforce it: it was killed or hangs, or it is gone and
 * background jobs still write. A small shell process does it then. It reads "busy" from its stdin at
 * least every second while there is something to watch and "idle" otherwise, so it notices silence and,
 * by the end of the input, that oppi is gone. It empties logs that are open and too large (they are
 * written in append mode, so that frees the space), and ends once oppi and all writers are gone.
 */
const LOG_GUARD = String.raw`
limit=$1 dir=$2 pid=$3 busy=
shopt -s nullglob
is_open() { local fd; for fd in /proc/[0-9]*/fd/*; do [ "$fd" -ef "$1" ] && return 0; done; return 1; }
too_large() {
	local size
	size=$(stat -c %s "$1") || return 1
	[ "$size" -gt "$limit" ] && return 0
	[ "$size" -gt ${SMALL_LOG_BYTES} ] || return 1
	set -- $(stat -f -c '%a %S' "$dir")
	[ $# = 2 ] && [ $(($1 * $2)) -lt $((size / 9)) ]
}
check() {
	local log
	for log in "$dir/run-$pid-"*.log; do
		too_large "$log" && is_open "$log" && printf '[oppi: earlier output dropped: the log was too large]
' > "$log"
	done
}
any_open() { local log; for log in "$dir/run-$pid-"*.log; do is_open "$log" && return 0; done; return 1; }
while :; do
	if [ "$busy" ]; then read -r -t 2 word; else read -r word; fi
	code=$?
	if [ $code = 0 ]; then busy=; [ "$word" = busy ] && busy=1
	elif [ $code -gt 128 ]; then check
	else break; fi
done
while any_open; do for i in 1 2 3 4 5 6 7 8 9 10; do check; sleep 0.5; done; done`;

let guard: { process: ReturnType<typeof spawn>; dir: string } | undefined;
let lastSign = 0;

/** Tell the guard that there are logs to watch in `dir`; starts it if needed. */
function showSign(dir: string) {
	if (!HAS_PROC || (guard?.dir === dir && Date.now() - lastSign < 500)) return;
	lastSign = Date.now();
	if (guard?.dir !== dir) {
		guard?.process.stdin?.end();
		const { BASH_ENV: _, ...env } = process.env;
		const child = spawn("bash", ["-c", LOG_GUARD, "oppi-log-guard", String(MAX_LOG_BYTES), dir, String(process.pid)], { cwd: "/", detached: true, env, stdio: ["pipe", "ignore", "ignore"] });
		const gone = () => {
			if (guard?.process === child) guard = undefined;
		};
		child.once("error", gone).once("exit", gone);
		child.stdin!.on("error", gone);
		child.unref();
		(child.stdin as any).unref();
		guard = { process: child, dir };
	}
	guard.process.stdin!.write("busy\n");
}

function showIdle() {
	if (running.size > 0 || heldLogs.size > 0) return;
	lastSign = 0;
	guard?.process.stdin!.write("idle\n");
}

/** Logs that background jobs still had open when their command returned: emptied when they pass the limit. */
const heldLogs = new Set<string>();
let heldLogsTimer: NodeJS.Timeout | undefined;

function watchHeldLog(file: string) {
	heldLogs.add(file);
	heldLogsTimer ??= setInterval(() => {
		for (const log of heldLogs) {
			try {
				showSign(dirname(log));
				if (statSync(log).size <= MAX_LOG_BYTES) continue;
				truncateSync(log); // the jobs append, so they go on at the new end
				appendFileSync(log, `[oppi: earlier output dropped: the log passed ${formatBytes(MAX_LOG_BYTES)}]\n`);
			} catch {
				heldLogs.delete(log);
			}
		}
		if (heldLogs.size === 0) {
			clearInterval(heldLogsTimer);
			heldLogsTimer = undefined;
			showIdle();
		}
	}, LIVE_UPDATE_MS).unref();
}

/** Whether a log has grown too large: past the limit, or past what the disk can take with a tenth to spare. */
function isTooLarge(fd: number, dir: string): boolean {
	const { size } = fstatSync(fd);
	if (size > MAX_LOG_BYTES) return true;
	if (size < SMALL_LOG_BYTES) return false;
	try {
		const { bavail, bsize } = statfsSync(dir);
		return bavail * bsize < size / 9;
	} catch {
		return false;
	}
}

/**
 * The command's output as the model gets it. The log is kept if the output was cut or if background
 * jobs (`since`: when the command started) still write to it, and removed otherwise.
 */
async function takeOutput(outputFile: string, fd: number, since: number, capped: boolean): Promise<{ text: string; fullPath?: string; notes: string[] }> {
	const dir = dirname(outputFile);
	const notes: string[] = [];
	// the command's own writes may have failed, or be about to
	if (diskIsFull(dir)) notes.push(`[no space left in ${dir}: output may be incomplete. Free disk space or set OPPI_OUTPUT_DIR.]`);
	// only what was written up to now: background jobs may keep appending
	let { size, nlink } = fstatSync(fd);
	// but a process that outlived the shell may be about to end, such as `tee` in `> >(tee file)`
	const held = () => holdersOf(outputFile, since).length > 0;
	const until = Date.now() + HOLDER_GRACE_MS;
	let isHeld = held();
	while (isHeld && Date.now() < until) {
		await sleep(10);
		isHeld = held();
	}
	if (!isHeld) ({ size, nlink } = fstatSync(fd));
	let ends: Ends;
	if (size <= WHOLE_READ_BYTES) {
		const text = collapseCarriageReturns(readRange(fd, 0, size).toString("utf8"));
		ends = { head: text, tail: text, length: text.length, lines: countLines(text) };
	} else ends = await scanFile(fd, size, MAX_OUTPUT_CHARS + 2);
	const isCut = ends.length > MAX_OUTPUT_CHARS;
	let kept: string | undefined;
	if (nlink === 0) {
		if (isCut || isHeld) notes.push("[full output not saved: its file was deleted while the command ran]");
	} else if (isCut || isHeld) {
		kept = outputFile;
		if (isCut) {
			const fullPath = outputFile.replace(/\.log$/, ".full.log");
			try {
				renameSync(outputFile, fullPath); // jobs that have it open keep writing to it
				kept = fullPath;
			} catch {}
		}
		if (isHeld) {
			notes.push(`[background jobs still have this command's output open; what they write goes to ${kept}]`);
			watchHeldLog(kept);
		}
	} else remove(outputFile);
	if (kept && capped && size > CAPPED_KEEP_BYTES) {
		truncateSync(kept, CAPPED_KEEP_BYTES);
		notes.push(`[only the first ${formatBytes(CAPPED_KEEP_BYTES)} of the output are saved, in ${kept}]`);
		return { text: cutMiddle(ends, MAX_OUTPUT_CHARS), fullPath: kept, notes };
	}
	return { text: isCut ? cutMiddle(ends, MAX_OUTPUT_CHARS, kept) : ends.head, fullPath: isCut ? kept : undefined, notes };
}

/** TUI: hand the end of the growing log to onUpdate, as Pi's bash tool does. Returns a function that stops it. */
function streamOutput(fd: number, onUpdate: (result: any) => void): () => void {
	let seen = 0;
	const timer = setInterval(() => {
		try {
			const { size } = fstatSync(fd);
			if (size === seen) return;
			seen = size;
			const length = Math.min(size, 2 * DEFAULT_MAX_BYTES);
			let bytes = readRange(fd, size - length, length);
			if (length < size) while (bytes.length && (bytes[0] & 0xc0) === 0x80) bytes = bytes.subarray(1);
			const text = truncateTail(collapseCarriageReturns(bytes.toString("utf8"))).content;
			onUpdate({ content: [{ type: "text", text }], details: undefined });
		} catch {}
	}, LIVE_UPDATE_MS);
	return () => clearInterval(timer);
}

let runCounter = 0;

interface Running {
	/** Stop the foreground, as Esc does. */
	abort: () => Promise<unknown>;
	/** Kill it without waiting. */
	kill: () => void;
}
const running = new Set<Running>();

const stopAll = () => Promise.all([...running].map((run) => run.abort()));

/**
 * Commands run in their own session, so Ctrl-C does not reach them, and in print and JSON modes it
 * just kills Pi. Stop the foreground first, then die of the signal. (The listeners Pi's libraries have
 * only re-raise it when they are alone, so they wait for this one.)
 */
const onSigint = () =>
	void stopAll().finally(() => {
		process.off("SIGINT", onSigint);
		process.kill(process.pid, "SIGINT");
	});

/** Pi may exit while a command is running or being stopped, e.g. on a second SIGTERM: leave nothing frozen or running. */
const onExit = () => {
	for (const run of running) {
		try {
			run.kill();
		} catch {}
	}
};

function register(run: Running) {
	if (running.size === 0) {
		process.on("exit", onExit);
		if (!WIN) process.on("SIGINT", onSigint);
	}
	running.add(run);
}

function unregister(run: Running) {
	running.delete(run);
	if (running.size > 0) return;
	process.off("exit", onExit);
	process.off("SIGINT", onSigint);
}

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	/** Why the command was stopped, if it was. */
	cause?: "timeout" | "abort" | "output";
	/** What stopping it did. */
	stopped?: Stopped;
	seconds: number;
	output: string;
	fullPath?: string;
	notes: string[];
}

/** A new, empty log file of our own. */
function createOutputFile(): { outputFile: string; fd: number } {
	let dir = OUTPUT_DIR;
	try {
		dir = outputDirectory();
		const outputFile = join(realpathSync(dir), `run-${process.pid}-${++runCounter}-${randomBytes(6).toString("hex")}.log`);
		// appending, so that a program that opens /dev/stderr anew and the rest don't write over each other
		return { outputFile, fd: openSync(outputFile, "ax+", 0o600) };
	} catch (error: any) {
		const reason = isFull(error) ? "no space left on device" : error.message;
		throw new Error(`The command was not run: cannot create its output file in ${dir} (${reason}). Free disk space or set OPPI_OUTPUT_DIR.`);
	}
}

/** The shell's stdin: empty as with "ignore", but open for writing too (see isBackgroundJob). */
function openNull(): number | "ignore" {
	try {
		return WIN ? "ignore" : openSync("/dev/null", "r+");
	} catch {
		return "ignore";
	}
}

let pruned = false;

async function runShell(
	command: string,
	cwd: string,
	timeoutS: number,
	shellPath: string | undefined,
	abort?: AbortSignal,
	onUpdate?: (result: any) => void,
): Promise<ShellRun> {
	if (abort?.aborted) return { exitCode: null, signal: null, cause: "abort", seconds: 0, output: "", notes: [] };
	const { shell, args, commandTransport } = shellConfig(shellPath);
	const viaStdin = commandTransport === "stdin"; // the legacy WSL bash.exe launcher mangles -c quoting
	const viaEnv = commandTransport === "env"; // Git Bash / MSYS2 / Cygwin reads command from PI_BASH_COMMAND (avoids Cygwin 8 KB / newline argv truncation)
	const spawnArgs = viaStdin || viaEnv ? args : [...args, command];
	const env = viaEnv ? { ...process.env, PI_BASH_COMMAND: command } : process.env;
	const { outputFile, fd } = createOutputFile();
	const dir = dirname(outputFile);
	if (!pruned) {
		pruned = true;
		setTimeout(pruneLogs, 1000, dir).unref();
	}
	showSign(dir);
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps the descriptor can
	// write to it forever without blocking this call or getting SIGPIPE when the call returns.
	const stdin = viaStdin ? "pipe" : openNull();
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(shell, spawnArgs, { cwd, detached: !WIN, windowsHide: true, stdio: [stdin, fd, fd], env });
	} catch (error) {
		closeSync(fd);
		remove(outputFile);
		showIdle();
		throw error;
	} finally {
		if (typeof stdin === "number") closeSync(stdin);
	}
	if (viaStdin) child.stdin?.on("error", () => {}).end(command);
	const pid = child.pid;
	const since = (pid !== undefined && HAS_PROC && readProc(pid)?.start) || 0;
	const foreground = pid !== undefined && HAS_PROC ? new Foreground(pid, shell, command) : undefined;
	let exited = false;
	let cause: ShellRun["cause"];
	let stopping: Promise<Stopped> | undefined;
	let giveUp: (end: { code: null; sig: null }) => void = () => {};
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		giveUp = resolve;
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const stop = (why: ShellRun["cause"]) => {
		if (stopping || exited || pid === undefined) return stopping;
		cause = why;
		stopping = foreground ? foreground.stop() : WIN ? killTree(pid) : stopGroup(pid, () => exited);
		// a shell that became another user's process (sudo as the last command) can't be stopped or waited for
		void stopping.then(async ({ stuck }) => {
			if (!stuck.some((p) => p.pid === pid)) return;
			child.unref();
			giveUp({ code: null, sig: null });
		});
		return stopping;
	};
	const run: Running = {
		abort: async () => stop("abort"),
		kill: () => {
			if (pid === undefined) return;
			if (foreground) {
				if (!exited || stopping) foreground.kill(); // the shell may have ended before the rest
			} else if (!exited) {
				if (WIN) spawnSync(TASKKILL, ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
				else signal(-pid, "SIGKILL");
			}
			if (holdersOf(outputFile, since).every((p) => foreground?.includes(p))) remove(outputFile);
		},
	};
	const onAbort = () => void stop("abort");
	const timer = setTimeout(() => void stop("timeout"), timeoutS * 1000);
	const sizeTimer = setInterval(() => {
		showSign(dir);
		if (isTooLarge(fd, dir)) void stop("output");
	}, LIVE_UPDATE_MS);
	abort?.addEventListener("abort", onAbort, { once: true });
	register(run);
	if (onUpdate) onUpdate({ content: [], details: undefined });
	const stopStreaming = onUpdate ? streamOutput(fd, onUpdate) : undefined;
	let kept = false;
	try {
		const { code, sig } = await done;
		let stopped = await stopping;
		clearInterval(sizeTimer);
		if (cause === "output" && stopped?.jobs) {
			// a background job may be what wrote so much
			const writers = holdersOf(outputFile, since);
			for (const p of writers) send(p, "SIGKILL");
			await waitUntil(() => !writers.some(isAlive), SETTLE_MS);
			stopped = { ...stopped, jobs: stopped.jobs.filter(isAlive) };
		}
		if (stopped && !stopped.stopped) cause = stopped = undefined; // it ended just before
		const { text, fullPath, notes } = await takeOutput(outputFile, fd, since, cause === "output");
		kept = true;
		return { exitCode: code, signal: sig, cause, stopped, seconds: (Date.now() - started) / 1000, output: text, fullPath, notes };
	} finally {
		clearTimeout(timer);
		clearInterval(sizeTimer);
		stopStreaming?.();
		abort?.removeEventListener("abort", onAbort);
		unregister(run);
		closeSync(fd);
		if (!kept) remove(outputFile);
		showIdle();
	}
}

const formatBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.ceil(n / 1e3)} KB`);

const named = (p: Proc) => `${p.name} (pid ${p.pid})`;

function describeJobs(jobs: Proc[]): string {
	const more = jobs.length > MAX_LISTED_JOBS ? ` and ${jobs.length - MAX_LISTED_JOBS} more` : "";
	return `background jobs still running: ${jobs.slice(0, MAX_LISTED_JOBS).map(named).join(", ")}${more}`;
}

/** What became of the command and its background jobs, as seen after stopping it. */
function describeStop({ stuck, jobs }: Stopped): string {
	const jobsText = !jobs ? "so were background jobs it started" : jobs.length ? describeJobs(jobs) : "no background jobs were found running";
	if (stuck.length === 0) return `the command was stopped; ${jobsText}`;
	return `could not stop ${stuck.map(named).join(", ")}, still running (not permitted, or stuck in the kernel); the rest of the command was stopped; ${jobsText}`;
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// File writes
// ---------------------------------------------------------------------------------------------

function writeAll(fd: number, data: Buffer, from: number, to: number) {
	while (from < to) from += writeSync(fd, data, from, to - from, from);
}

/**
 * Replace the content of a file, or create it. Existing files are written in place, so everything that
 * refers to them keeps working: hard links, processes that have them open (`tail -f`), single-file
 * container mounts; and owner, mode, ACLs and extended attributes stay. A full disk loses nothing: what
 * the new content is longer by is written first, behind the old content, and taken off again if it does
 * not fit; the rest goes into space the file already has. This is done without yielding, so that Pi's
 * exit can't come between; only SIGKILL or a power cut in that instant leaves a mix of old and new.
 * `length` is that of the content being replaced, if the caller has read it: what another program has
 * added behind it since then is left alone, unless the new content is of another length.
 */
export async function writeInPlace(path: string, content: string, length?: number): Promise<void> {
	const old = await stat(path).catch(() => undefined);
	if (old?.isFIFO()) throw new Error(`Cannot write ${path}: it is a named pipe, and writing waits until something reads it. Use bash instead.`);
	if (old && !old.isFile()) return writeFile(path, content, "utf-8"); // a device or pipe, or a directory, which fails
	const data = Buffer.from(content, "utf-8");
	const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT, 0o666);
	try {
		const now = fstatSync(fd).size;
		const size = length === data.length && now > length ? length : now;
		let before: Buffer | undefined;
		try {
			if (size > 0) before = readFileSync(path);
		} catch {} // write-only
		try {
			writeAll(fd, data, Math.min(size, data.length), data.length);
			writeAll(fd, data, 0, Math.min(size, data.length));
			// Only to shorten it: anything longer is what another program has added since.
			if (data.length < size) ftruncateSync(fd, data.length);
		} catch (error: any) {
			if (size === now) ftruncateSync(fd, size);
			if (before) writeAll(fd, before, 0, size); // copy-on-write filesystems can fail in the second step
			if (!old) remove(realpathSync(path)); // the file, not a link to it
			throw isFull(error) ? new Error(`Cannot write ${path}: no space left on device (${error.code}). The file was not ${old ? "changed" : "created"}.`) : error;
		}
	} finally {
		closeSync(fd);
	}
}

/** An abort counts until the write begins: after that the write completes, and saying "aborted" would be wrong. */
function abortUntilWrite(abort: AbortSignal | undefined) {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (abort?.aborted) onAbort();
	else abort?.addEventListener("abort", onAbort, { once: true });
	return { signal: controller.signal, beginWrite: () => abort?.removeEventListener("abort", onAbort) };
}

/**
 * Pi runs the tool calls of a turn in parallel, starting them in order. A model that writes a file and
 * reads or runs it in the same turn expects the new content, so read and bash first wait for the writes
 * and edits that were started before them. Calls that change no file do not wait for each other.
 */
const pendingWrites = new Set<Promise<unknown>>();

/** Resolves when `abort` fires; `done` drops the listener. */
function onceAborted(abort: AbortSignal | undefined) {
	let listener = () => {};
	const aborted = new Promise<void>((resolve) => {
		listener = resolve;
		if (abort?.aborted) resolve();
		else abort?.addEventListener("abort", listener, { once: true });
	});
	return { aborted, done: () => abort?.removeEventListener("abort", listener) };
}

/** To be called before anything is awaited, so that it sees just the calls started earlier. */
async function earlierWrites(abort: AbortSignal | undefined): Promise<void> {
	if (pendingWrites.size === 0) return;
	const { aborted, done } = onceAborted(abort);
	await Promise.race([Promise.allSettled([...pendingWrites]), aborted]);
	done();
}

const fileQueues = new Map<string, Promise<unknown>>();

/**
 * Run a write or edit of `path` after those of the same file started earlier, by whatever name: Pi queues
 * them by real path, which differs between hard links. Also to be called before anything is awaited.
 */
async function changeFile<T>(path: string, cwd: string, abort: AbortSignal | undefined, change: () => Promise<T>): Promise<T> {
	let key: string | undefined;
	try {
		// as Pi resolves it; a name this misses is still queued by Pi
		const name = path.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir());
		const info = statSync(resolve(cwd, name), { bigint: true });
		key = `${info.dev}:${info.ino}`;
	} catch {}
	const { aborted, done } = onceAborted(abort);
	const before = key === undefined ? undefined : fileQueues.get(key);
	const run = (async () => {
		if (before) await Promise.race([before, aborted]);
		return change();
	})();
	const pending = Promise.race([run.catch(() => {}), aborted]);
	pendingWrites.add(pending);
	const queue = Promise.allSettled([before, run]);
	if (key !== undefined) fileQueues.set(key, queue);
	try {
		return await run;
	} finally {
		done();
		pendingWrites.delete(pending);
		if (key !== undefined && fileQueues.get(key) === queue) fileQueues.delete(key);
	}
}

const toLF = (text: string) => text.replace(/\r\n?/g, "\n");

/** Pi's normalizeForFuzzyMatch, which it does not export. */
const fuzzy = (text: string) =>
	text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

/**
 * Apply edits as Pi's edit does, but leave line endings outside them alone. Pi matches on text with all
 * line endings turned into \n and writes back one kind for the whole file; here the places it matched
 * are mapped to the original text. New lines get the ending used where they are inserted. `expected` is
 * Pi's result; undefined if this one differs from it in more than line endings.
 */
export function applyEdits(original: string, edits: { oldText: string; newText: string }[], expected: string): string | undefined {
	const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
	const raw = original.slice(bom.length);
	const lf = toLF(raw);
	const crlfs: number[] = []; // positions in `lf` of the newlines that are \r\n in `raw`
	for (let i = raw.indexOf("\r\n"); i !== -1; i = raw.indexOf("\r\n", i + 2)) crlfs.push(i - crlfs.length);
	const crlfsBefore = (at: number) => {
		let low = 0;
		for (let high = crlfs.length; low < high; ) {
			const middle = (low + high) >> 1;
			if (crlfs[middle] < at) low = middle + 1;
			else high = middle;
		}
		return low;
	};
	const toRaw = (at: number) => at + crlfsBefore(at);
	const endingAt = (at: number) => (raw[toRaw(at)] !== "\r" ? "\n" : raw[toRaw(at) + 1] === "\n" ? "\r\n" : "\r");
	const hasLF = raw.includes("\n");
	/** The line ending used around `at`; a lone \r counts as one only in a file without \n. */
	const endingNear = (at: number) => {
		const isEnding = (i: number) => !hasLF || endingAt(i) !== "\r";
		for (let i = lf.indexOf("\n", at); i !== -1; i = lf.indexOf("\n", i + 1)) if (isEnding(i)) return endingAt(i);
		for (let i = at > 0 ? lf.lastIndexOf("\n", at - 1) : -1; i !== -1; i = i > 0 ? lf.lastIndexOf("\n", i - 1) : -1) if (isEnding(i)) return endingAt(i);
		return "\n";
	};

	const wanted = edits.map((e) => ({ oldText: toLF(e.oldText), newText: e.newText.replace(/\r\n/g, "\n") }));
	const locate = (text: string) =>
		wanted
			.map(({ oldText, newText }) => {
				const found = text.includes(oldText) ? oldText : fuzzy(oldText);
				const start = text.indexOf(found);
				return { start, end: start + found.length, newText };
			})
			.sort((a, b) => a.start - b.start);
	let changes: { start: number; end: number; newText: string }[];
	if (wanted.every((e) => lf.includes(e.oldText))) changes = locate(lf);
	else {
		// a fuzzy match rewrites the lines it touches from their normalized form
		const base = fuzzy(lf);
		const starts = (text: string) => [0, ...[...text.matchAll(/\n/g)].map((m) => m.index + 1)];
		const [lfStarts, baseStarts] = [starts(lf), starts(base)];
		const lineAt = (at: number) => baseStarts.findLastIndex((s) => s <= at);
		const endOfLine = (from: number[], line: number, text: string) => from[line + 1] ?? text.length;
		const groups: { first: number; last: number; parts: typeof changes }[] = [];
		for (const part of locate(base)) {
			if (part.start === -1) return undefined;
			const [first, last] = [lineAt(part.start), lineAt(part.end - 1)];
			const group = groups.at(-1);
			if (group && first <= group.last) {
				group.last = Math.max(group.last, last);
				group.parts.push(part);
			} else groups.push({ first, last, parts: [part] });
		}
		changes = groups.map(({ first, last, parts }) => {
			let at = baseStarts[first];
			let newText = "";
			for (const part of parts) {
				newText += base.slice(at, part.start) + part.newText;
				at = part.end;
			}
			newText += base.slice(at, endOfLine(baseStarts, last, base));
			return { start: lfStarts[first], end: endOfLine(lfStarts, last, lf), newText };
		});
	}

	let result = "";
	let done = 0; // position in `lf`
	for (let { start, end, newText } of changes) {
		// what an edit repeats unchanged keeps its bytes too
		let [from, to] = [0, newText.length];
		const same = (inFile: number, inNew: number) => lf[inFile] === (newText[inNew] === "\r" ? "\n" : newText[inNew]);
		while (start < end && from < to && same(start, from)) start++, from++;
		while (start < end && from < to && same(end - 1, to - 1)) end--, to--;
		result += raw.slice(toRaw(done), toRaw(start)) + newText.slice(from, to).replace(/\n/g, endingNear(start));
		done = end;
	}
	result += raw.slice(toRaw(done));
	return toLF(result) === toLF(expected.slice(bom.length)) ? bom + result : undefined;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` })),
});

function bashTool(cwd: string) {
	return {
		...renderers(createBashToolDefinition(cwd), bashArgs),
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Run bash commands",
		parameters: bashSchema,
		prepareArguments: (args: unknown) => {
			return requireArgs("bash", bashArgs(args), { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id: string, params: { command: string; timeout?: number }, abort: AbortSignal | undefined, onUpdate: ((result: any) => void) | undefined, ctx: any) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			await earlierWrites(abort);
			const settings = piSettings(cwd, ctx);
			const prefix = settings.getShellCommandPrefix();
			const command = prefix ? `${prefix}\n${params.command}` : params.command;
			const run = await runShell(command, cwd, timeoutS, settings.getShellPath(), abort, ctx?.mode === "tui" ? onUpdate : undefined);
			const { output, fullPath } = run;
			const notes = [...run.notes];
			const timedOut = run.cause === "timeout";
			if (run.cause === "abort") {
				const { stuck = [], jobs = [] } = run.stopped ?? {};
				notes.push(stuck.length ? `[command aborted: ${describeStop({ stopped: true, stuck, jobs })}]` : jobs.length ? `[command aborted; ${describeJobs(jobs)}]` : "[command aborted]");
			} else if (run.cause === "output")
				notes.push(
					`[too much output: ${describeStop(run.stopped!)}. It passed the limit of ${formatBytes(MAX_LOG_BYTES)}, or what the disk has room for. Run it again with its output filtered or redirected to a file.]`,
				);
			else if (timedOut)
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: ${describeStop(run.stopped!)}. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			else if (run.exitCode !== 0) notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (!timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: { exitCode: run.exitCode, timedOut, seconds: run.seconds, fullOutputPath: fullPath },
				isError: run.cause !== undefined || run.exitCode !== 0,
			};
		},
	};
}

/** The text of a PDF, page by page, through poppler's pdftotext. */
async function pdfText(path: string, abort?: AbortSignal): Promise<string> {
	const run = await new Promise<{ code: number | null; out: string; err: string; missing: boolean }>((resolve) => {
		const child = execFile(
			"pdftotext",
			["-layout", "-enc", "UTF-8", path, "-"],
			{ maxBuffer: PDF_MAX_BYTES, timeout: PDF_TIMEOUT_MS, signal: abort, windowsHide: true },
			(error: any, out, err) => resolve({ code: error ? (child.exitCode ?? -1) : 0, out, err: err.trim() || error?.message || "", missing: error?.code === "ENOENT" }),
		);
	});
	if (run.missing)
		throw new Error(
			`Cannot read ${path}: it is a PDF, and pdftotext, which extracts the text, is not installed. Install it (apt-get install poppler-utils; dnf install poppler-utils; pacman -S poppler; apk add poppler-utils; brew install poppler) and read the file again.`,
		);
	if (run.code !== 0) throw new Error(`Cannot read ${path}: pdftotext failed on this PDF (${run.err.split("\n")[0]}).`);
	const pages = run.out.replace(/\f$/, "").split("\f");
	if (run.out.trim() === "")
		return `[PDF with ${pages.length} page${pages.length === 1 ? "" : "s"} and no text in it, probably scanned. To see a page: pdftoppm -r 100 -png -f 1 -l 1 '${path}' /tmp/page, then read the image.]`;
	return pages.map((page, i) => `--- page ${i + 1} of ${pages.length} ---\n${page.trimEnd()}`).join("\n");
}

/** Reading these would block or never end, and can take data meant for another process. */
function notReadable(info: Stats): string | undefined {
	if (info.isFIFO()) return "a named pipe or pipe";
	if (info.isSocket()) return "a socket";
	if (info.isCharacterDevice() || info.isBlockDevice()) return "a device";
}

async function startOf(path: string, length: number): Promise<string> {
	const handle = await open(path, "r");
	try {
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, 0);
		return buffer.toString("latin1", 0, bytesRead);
	} finally {
		await handle.close();
	}
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		...renderers(base, readArgs),
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs("read", readArgs(args), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			await earlierWrites(abort);
			const autoResizeImages = piSettings(ctx?.cwd || cwd, ctx).getImageAutoResize();
			let isImage = false;
			const operations = {
				access: async (path: string) => {
					await access(path, constants.R_OK);
					const kind = notReadable(await stat(path));
					if (kind) throw new Error(`Cannot read ${params.path}: it is ${kind}, not a file. Use bash with a timeout and a limit (e.g. timeout 5 head -c 1000 PATH) if you need data from it.`);
				},
				detectImageMimeType: async (path: string) => {
					const type = await detectSupportedImageMimeTypeFromFile(path);
					isImage = Boolean(type);
					return type;
				},
				readFile: async (path: string) =>
					!isImage && /^\s*%PDF-\d/.test(await startOf(path, 32)) ? Buffer.from(await pdfText(path, abort)) : readFile(path),
			};
			const result = await createReadToolDefinition(cwd, { autoResizeImages, operations }).execute(id, params, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				isImage && block.type === "text" ? { ...block, text: block.text.replace(/^Read image file (?:.* )?(?=\[)/, () => `Image ${params.path} `) } : block,
			);
			return { ...result, content };
		},
	};
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
});

/** Pi's edit decodes and re-encodes the whole file, which would destroy bytes that are not UTF-8. */
async function readTextFile(path: string): Promise<Buffer> {
	const problem = notReadable(await stat(path));
	if (problem) throw new Error(`Cannot edit ${path}: it is ${problem}. Use bash instead.`);
	const buffer = await readFile(path);
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		throw new Error(`Cannot edit ${path}: it is not valid UTF-8, and edit would corrupt it. The file was not changed; use bash (e.g. a Python script working on bytes) instead.`);
	}
	return buffer;
}

class ChangedMeanwhile extends Error {}

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		...renderers(base, (args) => {
			const out = editArgs(args);
			return base.prepareArguments ? base.prepareArguments(out) : out;
		}),
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		prepareArguments: (args: unknown) => {
			const out = editArgs(args);
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const { signal, beginWrite } = abortUntilWrite(abort);
			let original = "";
			const operations = {
				access: (path: string) => access(path, constants.R_OK | constants.W_OK),
				readFile: async (path: string) => {
					const buffer = await readTextFile(path);
					original = buffer.toString("utf-8");
					return buffer;
				},
				writeFile: async (path: string, result: string) => {
					const content = applyEdits(original, params.edits, result);
					if (content === undefined) throw new Error(`Cannot edit ${params.path} without changing line endings outside the edits. The file was not changed; use bash instead.`);
					// Something else may have written to it since, such as a program adding to its log. What it adds
					// during the write itself can still be lost if the edit changes the length.
					if (readFileSync(path, "utf-8") !== original) throw new ChangedMeanwhile(`${params.path} is being changed by something else. The edit was not made; try again, or use bash.`);
					beginWrite();
					await writeInPlace(path, content, Buffer.byteLength(original));
				},
			};
			const result: any = await changeFile(params.path, ctx?.cwd || cwd, abort, async () => {
				for (let attempt = 1; ; attempt++) {
					try {
						return await createEditToolDefinition(cwd, { operations }).execute(id, params, signal, onUpdate, ctx);
					} catch (error) {
						if (attempt === 5 || !(error instanceof ChangedMeanwhile)) throw error;
					}
				}
			}).finally(beginWrite);
			const diff: string = result.details?.diff ?? "";
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${cutHead(diff, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = params.edits?.length ?? 1;
			return { ...result, content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}` }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		...renderers(base, writeArgs),
		prepareArguments: (args: unknown) =>
			requireArgs("write", writeArgs(args), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const { signal, beginWrite } = abortUntilWrite(abort);
			const operations = {
				mkdir: async (dir: string) => void (await mkdir(dir, { recursive: true })),
				writeFile: (path: string, text: string) => {
					beginWrite();
					return writeInPlace(path, text);
				},
			};
			const result: any = await changeFile(params.path, ctx?.cwd || cwd, abort, () =>
				createWriteToolDefinition(cwd, { operations }).execute(id, params, signal, onUpdate, ctx),
			).finally(beginWrite);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

export default function oppi(pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(bashTool(cwd) as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	let started = false; // the run's tools are settled: from then on the active ones count, as tools can be activated during it
	pi.on("agent_start", () => void (started = true));
	pi.on("before_agent_start", (event: any, ctx: any) => {
		started = false;
		const options = event.systemPromptOptions ?? {};
		if (options.forceSystemPrompt !== undefined) return; // an earlier extension replaced the whole prompt
		const interactive = ctx?.mode === "tui" || ctx?.mode === "rpc";
		const dir = (options.cwd ?? ctx?.cwd ?? cwd).replace(/\\/g, "/");
		// Returning { systemPrompt } would freeze the text now, before later handlers have run: Pi's
		// built-in MCP extension adds its section in one of them. Render when Pi reads it instead.
		// It must stay enumerable: Pi copies the options with a spread for later turns.
		let rendering = false;
		Object.defineProperty(options, "forceSystemPrompt", {
			configurable: true,
			enumerable: true,
			// Never spread or copy `options` in here (or in systemPrompt): that reads this property again, without end.
			get: () => {
				if (rendering) return undefined; // as if no prompt were forced
				rendering = true;
				try {
					return systemPrompt(dir, options, interactive, started ? pi.getActiveTools() : undefined);
				} finally {
					rendering = false;
				}
			},
			set: (value: string | undefined) => Object.defineProperty(options, "forceSystemPrompt", { configurable: true, enumerable: true, writable: true, value }),
		});
	});
	pi.on("session_shutdown", async () => {
		await stopAll();
	});
}
