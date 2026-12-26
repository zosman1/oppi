/**
 * oppi remote, the bridge: lets `oppi remote` (remote/hub.mjs) show and steer this session from a phone.
 *
 * Off until the user runs /remote here, or has run `oppi remote enable` ({"enabled": true} in
 * <agentDir>/oppi-remote/config.json; nothing is ever read from the project). Only in the TUI: print,
 * JSON and RPC runs never listen. It then serves JSON lines on a unix socket:
 *
 *   $XDG_RUNTIME_DIR/oppi/<sid>.sock and <sid>.json   (else /tmp/oppi-<uid>/)
 *
 * WHO CAN CONNECT. The directory is 0700 and owned by the user, which keeps other users out. It does NOT
 * keep out processes of the same user, and that includes commands the agent runs: they can open the socket
 * and send messages or answer a permission dialog, just as they could type into the terminal with tmux
 * or read the user's keys. A token file would not help, since such a process could read it too. Whoever needs
 * the agent held back must run it as another user or in a sandbox. What the bridge does guarantee: bypass
 * mode can't be set through it, and whatever comes in through it is marked in the terminal.
 *
 * Pi awaits event handlers, so nothing here waits for a client: slow ones are dropped.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { detectSupportedImageMimeTypeFromFile, getAgentDir, resizeImage } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { asTyped, todosAreOld, todosFromBranch } from "./ui.ts";

const VERSION = 1;
const ITEM_BYTES = 20 * 1024;
const SNAPSHOT_ITEMS = 200;
const SNAPSHOT_BYTES = 2 * 1024 * 1024;
const RING_EVENTS = 1000;
const RING_BYTES = 8 * 1024 * 1024;
const LINE_BYTES = 1024 * 1024; // one request
const BACKLOG_BYTES = 8 * 1024 * 1024; // unread output after which a client is dropped
const MAX_CLIENTS = 16;
const MAX_FILES = 20;
const FILE_BYTES = 20 * 1024 * 1024;
const DIFF_BYTES = 500 * 1024;
const DELTA_MS = 100;
const TOOL_UPDATE_MS = 1000;
const STATE_MS = 50;
const RESUME_WAIT_MS = 200;
const DEDUPE_MS = 10 * 60_000;
const ACCEPT_MS = 5000;
/** How long a message may wait for a question to be answered. Less than DEDUPE_MS, so that a repeated request still finds the first one. */
const QUESTION_MS = 9 * 60_000;
const ATTACH_MS = 25_000; // Pi waits for attach.ts to read the files; the hub gives up after 30 s

const REMOTE_MODES = ["auto", "default", "accept-edits", "plan"];
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Marks a message as sent from the phone, in the terminal and in the session file. */
const MARK = "oppi-remote";
const SHARED = Symbol.for("oppi.remote");

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

export interface Item {
	id: string;
	role: "user" | "assistant" | "tool" | "notice";
	ts: number;
	text?: string;
	thinking?: string;
	tool?: { name: string; args: unknown; status: "running" | "ok" | "error"; output: string; durationMs?: number; diff?: string };
	images?: number;
	source?: "remote" | "terminal";
	/** Of a message from the phone: the request that sent it. */
	rid?: string;
	truncated?: boolean;
}

export interface Dialog {
	id: string;
	kind: "select" | "input" | "confirm";
	title: string;
	detail?: string;
	options?: string[];
	/** Can only be answered in the terminal. */
	local?: boolean;
}

/** At most `limit` bytes of UTF-8, keeping the start and the end. */
export function cap(text: string, limit = ITEM_BYTES): { text: string; truncated: boolean } {
	if (text.length * 3 <= limit) return { text, truncated: false };
	const bytes = Buffer.from(text);
	if (bytes.length <= limit) return { text, truncated: false };
	const half = Math.floor((limit - 64) / 2);
	const head = bytes.subarray(0, half).toString().replace(/\ufffd+$/, "");
	const tail = bytes.subarray(-half).toString().replace(/^\ufffd+/, "");
	return { text: `${head}\n[… ${bytes.length - 2 * half} bytes not shown …]\n${tail}`, truncated: true };
}

/** Tool arguments with long strings shortened, so a written file is not sent whole. */
export function capArgs(args: unknown, limit = ITEM_BYTES): { args: unknown; truncated: boolean } {
	let truncated = false;
	let room = limit;
	const walk = (value: unknown, depth: number): unknown => {
		if (typeof value === "string") {
			const cut = cap(value, Math.max(256, Math.min(room, limit / 2)));
			room -= Buffer.byteLength(cut.text);
			truncated ||= cut.truncated;
			return cut.text;
		}
		if (value === null || typeof value !== "object") return typeof value === "bigint" ? String(value) : value;
		if (depth > 6 || room <= 0) {
			truncated = true;
			return "…";
		}
		if (Array.isArray(value)) {
			if (value.length > 100) truncated = true;
			return value.slice(0, 100).map((v) => walk(v, depth + 1));
		}
		const entries = Object.entries(value);
		if (entries.length > 100) truncated = true;
		return Object.fromEntries(entries.slice(0, 100).map(([k, v]) => [k.slice(0, 200), walk(v, depth + 1)]));
	};
	return { args: walk(args, 0), truncated };
}

/** One printable line, for titles and names. */
export const oneLine = (text: unknown, limit = 200) =>
	stripVTControlCharacters(String(text ?? ""))
		.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g, " ")
		.trim()
		.slice(0, limit);

/** Text from the phone, without anything the terminal would act on. */
const clean = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

const blocks = (content: unknown): any[] => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []);
export const textOf = (content: unknown, separator = "\n") =>
	blocks(content)
		.filter((b) => b?.type === "text")
		.map((b) => b.text ?? "")
		.join(separator);
const imagesOf = (content: unknown) => blocks(content).filter((b) => b?.type === "image").length;

type Draft = Omit<Item, "id" | "ts"> & { ts?: number };

function userDraft(message: any, remote: boolean, rid?: unknown): Draft {
	const { text, truncated } = cap(asTyped(textOf(message.content)));
	const images = imagesOf(message.content);
	return { role: "user", text, ts: message.timestamp, source: remote ? "remote" : "terminal", ...(typeof rid === "string" && { rid }), ...(images && { images }), ...(truncated && { truncated }) };
}

function assistantDraft(message: any): Draft | undefined {
	const text = cap(textOf(message.content, ""));
	const thinking = cap(
		blocks(message.content)
			.filter((b) => b?.type === "thinking")
			.map((b) => b.thinking ?? "")
			.join("\n\n"),
	);
	if (!text.text.trim() && !thinking.text.trim()) return undefined;
	return {
		role: "assistant",
		text: text.text,
		ts: message.timestamp,
		...(thinking.text.trim() && { thinking: thinking.text }),
		...((text.truncated || thinking.truncated) && { truncated: true }),
	};
}

const errorNotice = (message: any): Draft | undefined =>
	message.stopReason === "error" ? { role: "notice", text: `Error: ${cap(stripVTControlCharacters(String(message.errorMessage ?? "the model request failed")), 4096).text}`, ts: message.timestamp } : undefined;

function toolDraft(name: string, args: unknown, status: "running" | "ok" | "error", result?: any, durationMs?: number): Draft {
	const shown = capArgs(args);
	const output = cap(stripVTControlCharacters(textOf(result?.content)));
	const rawDiff = result?.details?.patch ?? result?.details?.diff;
	const diff = typeof rawDiff === "string" && rawDiff ? cap(rawDiff) : undefined;
	const images = imagesOf(result?.content);
	return {
		role: "tool",
		tool: { name, args: shown.args, status, output: output.text, ...(durationMs !== undefined && { durationMs: Math.round(durationMs) }), ...(diff && { diff: diff.text }) },
		...(images && { images }),
		...((shown.truncated || output.truncated || diff?.truncated) && { truncated: true }),
	};
}

/** The items of one session, in order, with ids that hold as long as the epoch does. */
export class Transcript {
	items: Item[] = [];
	private byId = new Map<string, Item>();
	private calls = new Map<string, { id: string; name: string; args: unknown }>();
	private n = 0;

	add(draft: Draft): Item {
		const item = { ...draft, id: `i${++this.n}`, ts: draft.ts ?? Date.now() };
		this.items.push(item);
		this.byId.set(item.id, item);
		return item;
	}
	get(id: string | undefined) {
		return id === undefined ? undefined : this.byId.get(id);
	}
	/** Replaces everything but id and time. */
	update(id: string, draft: Draft): Item {
		const item = this.byId.get(id)!;
		for (const key of Object.keys(item)) if (key !== "id" && key !== "ts") delete (item as any)[key];
		return Object.assign(item, draft, { id, ts: item.ts });
	}
	startTool(callId: string, name: string, args: unknown, ts?: number): Item {
		const item = this.add({ ...toolDraft(name, args, "running"), ts });
		this.calls.set(callId, { id: item.id, name, args }); // some servers reuse call ids: the latest counts
		return item;
	}
	setTool(callId: string, name: string, status: "running" | "ok" | "error", result: any, durationMs?: number, ts?: number): Item {
		const call = this.calls.get(callId);
		if (!call) return this.add({ ...toolDraft(name, {}, status, result, durationMs), ts });
		if (status !== "running") this.calls.delete(callId);
		return this.update(call.id, toolDraft(call.name, call.args, status, result, durationMs));
	}
	/** Loads a branch of the session file. Calls without a result are running only if the agent is. */
	load(entries: any[], working: boolean) {
		let remote: { rid?: unknown } | undefined;
		for (const entry of entries) {
			const ts = Date.parse(entry.timestamp) || undefined;
			if (entry.type === "custom" && entry.customType === MARK) remote = entry.data ?? {};
			else if (entry.type === "compaction") this.add({ role: "notice", text: "Context compacted.", ts });
			else if (entry.type === "custom_message" && entry.display) this.add({ role: "notice", text: cap(textOf(entry.content)).text, ts });
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "user") {
				this.add(userDraft(message, !!remote, remote?.rid));
				remote = undefined;
			} else if (message.role === "assistant") {
				const draft = assistantDraft(message);
				if (draft) this.add(draft);
				for (const b of blocks(message.content)) if (b?.type === "toolCall") this.startTool(b.id, b.name, b.arguments, message.timestamp);
				const error = errorNotice(message);
				if (error) this.add(error);
			} else if (message.role === "toolResult") {
				this.setTool(message.toolCallId, message.toolName, message.isError ? "error" : "ok", message, message.durationMs, message.timestamp);
			} else if (message.role === "bashExecution") {
				const failed = message.cancelled || (message.exitCode ?? 0) !== 0;
				this.add({ ...toolDraft("bash", { command: message.command }, failed ? "error" : "ok", { content: message.output }), ts: message.timestamp });
			}
		}
		if (working) return;
		for (const callId of [...this.calls.keys()]) this.setTool(callId, "", "error", { content: "(stopped before it finished)" });
	}
	/** Up to `limit` items before `beforeId` (or the last ones), within a byte budget. */
	page(limit: number, beforeId?: string): { items: Item[]; more: boolean } {
		let end = this.items.length;
		if (beforeId !== undefined) {
			end = this.items.findIndex((i) => i.id === beforeId);
			if (end < 0) throw new Error("Unknown beforeId; reload the session.");
		}
		let start = end;
		let bytes = 0;
		while (start > 0 && end - start < limit) {
			bytes += Buffer.byteLength(JSON.stringify(this.items[start - 1]));
			if (bytes > SNAPSHOT_BYTES && start < end) break;
			start--;
		}
		return { items: this.items.slice(start, end), more: start > 0 };
	}
}

/** The task list as the terminal shows it: a list from before the last finished answer is hidden (see ui.ts). */
export const todosFrom = (entries: any[]): unknown[] => (todosAreOld(entries) ? [] : todosFromBranch(entries));

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

/** The socket directory, created if needed. Throws unless it is ours alone. */
export function runtimeDir(env: NodeJS.ProcessEnv = process.env): string {
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("oppi remote needs Linux or macOS.");
	const base = env.XDG_RUNTIME_DIR;
	const dir = base && isAbsolute(base) && existsSync(base) ? join(base, "oppi") : `/tmp/oppi-${uid}`;
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (error: any) {
		if (error?.code !== "EEXIST") throw error;
	}
	const info = lstatSync(dir); // not stat: a symlink planted in /tmp must not be followed
	if (!info.isDirectory() || info.uid !== uid) throw new Error(`${dir} is not a directory owned by you; refusing to use it.`);
	if (info.mode & 0o077) chmodSync(dir, 0o700);
	return dir;
}

/** Removes what a crashed oppi left behind: its process is gone and nothing answers on its socket. */
function sweep(dir: string): void {
	for (const file of readdirSync(dir)) {
		const sid = /^([0-9a-f]{32})\.json$/.exec(file)?.[1];
		if (!sid) continue;
		try {
			process.kill(JSON.parse(readFileSync(join(dir, file), "utf8")).pid, 0);
			continue;
		} catch (error: any) {
			if (error?.code !== "ESRCH") continue;
		}
		const socket = createConnection(join(dir, `${sid}.sock`));
		socket.unref();
		socket.on("connect", () => socket.destroy());
		socket.on("error", () => remove([join(dir, `${sid}.sock`), join(dir, file)]));
	}
}

function remove(files: string[]): void {
	for (const file of files) {
		try {
			unlinkSync(file);
		} catch {}
	}
}

export function enabledInConfig(agentDir = getAgentDir()): boolean {
	try {
		return JSON.parse(readFileSync(join(agentDir, "oppi-remote", "config.json"), "utf8")).enabled === true;
	} catch {
		return false;
	}
}

/** Where the hub saves what the phone uploads to a session; send() takes files from nowhere else. */
export const uploadDir = (sid: string, agentDir = getAgentDir()) => join(agentDir, "oppi-remote", "uploads", sid);

/** The real paths of uploaded files. Throws for anything outside the upload directory. */
export function checkUploads(files: unknown, root: string): string[] {
	if (files === undefined) return [];
	if (!Array.isArray(files) || files.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files per message.`);
	if (!files.length) return [];
	return files.map((file) => {
		try {
			const real = realpathSync(String(file));
			if (isAbsolute(String(file)) && real.startsWith(realpathSync(root) + sep)) {
				const info = statSync(real);
				if (info.isFile() && info.size <= FILE_BYTES) return real;
			}
		} catch {}
		throw new Error("That file is not an upload of this session.");
	});
}

const GIT_BUFFER = 16 * 1024 * 1024;

/** git by absolute path: a relative folder on PATH would be looked up in the repository. */
function gitPath(): string {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(dir)) continue;
		try {
			const file = join(dir, "git");
			accessSync(file, constants.X_OK);
			if (statSync(file).isFile()) return file;
		} catch {}
	}
	throw new Error("git is not installed.");
}

function git(cwd: string, args: string[], extra: Record<string, string> = {}, maxBuffer = GIT_BUFFER) {
	// few variables, so that no GIT_* of the user's shell points elsewhere, and no API key goes along
	const env: Record<string, string> = { LC_ALL: "C.UTF-8", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none", ...extra };
	for (const name of ["PATH", "HOME", "XDG_CONFIG_HOME", "TMPDIR", "LD_LIBRARY_PATH"]) if (process.env[name]) env[name] = process.env[name]!;
	const file = gitPath();
	return new Promise<{ ok: boolean; stdout: string; full: boolean }>((resolve) => {
		execFile(file, args, { cwd, maxBuffer, timeout: 15_000, killSignal: "SIGKILL", env }, (error: any, stdout) =>
			resolve({ ok: !error, stdout, full: error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
		);
	});
}

type Git = (args: string[], maxBuffer?: number) => ReturnType<typeof git>;

/**
 * Look at a repository without its configuration. A repository can name programs in many places (filters,
 * diff drivers, fsmonitor, hooks, ssh and credential commands, included files, submodules), and git would
 * run them just to show a diff. So git gets a temporary folder as its GIT_DIR, with a config written here,
 * a copy of the index and the repository's objects. `rev-parse` and `config`, used to find those, run nothing.
 */
async function withoutConfig<T>(cwd: string, use: (git: Git, head: string) => Promise<T>): Promise<T> {
	const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside.stdout.trim() !== "true") throw new Error("This folder is not in a git repository.");
	const paths = ["index", "objects", "info/exclude"].flatMap((name) => ["--git-path", name]);
	const [found, head, settings, excludes] = await Promise.all([
		git(cwd, ["rev-parse", "--path-format=absolute", "--show-object-format", "--show-toplevel", ...paths]),
		git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]),
		git(cwd, ["config", "--null", "--get-regexp", "^core\\.(filemode|ignorecase|symlinks|precomposeunicode|autocrlf|eol)$"]),
		git(cwd, ["config", "--global", "--null", "--path", "--get", "core.excludesFile"]),
	]);
	const lines = found.stdout.replace(/\n$/, "").split("\n");
	const [format, top, index, objects, exclude] = lines;
	// a line break in a path would shift the others
	if (!found.ok || lines.length !== 5 || !/^sha\d+$/.test(format) || ![top, index, objects, exclude].every(isAbsolute))
		throw new Error("The changes of this repository can't be shown (git 2.31 or newer is needed).");

	const dir = await mkdtemp(join(tmpdir(), "oppi-git-"));
	try {
		const config = ["[core]", "repositoryformatversion = 1", "bare = false", "fsmonitor = false", "untrackedCache = false", "quotePath = false"];
		for (const entry of settings.stdout.split("\0")) {
			const [, key, value] = /^core\.([a-z]+)\n(true|false|yes|no|on|off|1|0|input|lf|crlf|native)$/i.exec(entry) ?? [];
			if (key) config.push(`${key} = ${value}`);
		}
		const ignore = excludes.stdout.split("\0")[0];
		if (/^[^\x00-\x1f"\\]+$/.test(ignore)) config.push(`excludesFile = "${ignore}"`);
		config.push("[extensions]", ...(format === "sha1" ? [] : [`objectFormat = ${format}`]));
		await mkdir(join(dir, "refs"));
		await mkdir(join(dir, "info"));
		await writeFile(join(dir, "config"), `${config.join("\n")}\n`);
		await writeFile(join(dir, "HEAD"), "ref: refs/heads/none\n");
		const file = async (path: string) => {
			const info = await lstat(path).catch(() => undefined);
			return info?.isFile() ? info : undefined;
		};
		if (await file(exclude)) await copyFile(exclude, join(dir, "info", "exclude"));
		const info = await file(index);
		if (info) {
			const copy = join(dir, "index");
			await copyFile(index, copy, constants.COPYFILE_FICLONE);
			// Files as new as the index are compared by content. A later time on the copy would hide their changes.
			await utimes(copy, info.atime, Math.floor(info.mtimeMs / 1000));
			for (const name of await readdir(dirname(index))) if (/^sharedindex\.[0-9a-f]+$/.test(name)) await symlink(join(dirname(index), name), join(dir, name));
		}
		const env = { GIT_DIR: dir, GIT_WORK_TREE: top, GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
		const commit = head.stdout.trim();
		return await use((args, maxBuffer) => git(cwd, args, env, maxBuffer), /^[0-9a-f]{40,64}$/.test(commit) ? commit : "");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Uncommitted changes under `cwd`, new files included. Changes inside submodules are left out. */
export function workingDiff(cwd: string, limit = DIFF_BYTES): Promise<{ diff: string; truncated: boolean }> {
	return withoutConfig(cwd, async (git, head) => {
		const base = head || (await git(["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
		const tracked = await git(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-color", "--relative", base, "--", "."], limit);
		if (!tracked.ok && !tracked.full) throw new Error("git diff failed.");
		let diff = tracked.stdout;
		let truncated = tracked.full;
		const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
		for (const file of untracked.stdout.split("\0")) {
			if (!file) continue;
			if (Buffer.byteLength(diff) >= limit) {
				truncated = true;
				break;
			}
			diff += await newFileDiff(cwd, file, limit);
		}
		const bytes = Buffer.from(diff);
		if (bytes.length > limit) {
			diff = bytes.subarray(0, limit).toString().replace(/\ufffd+$/, "");
			truncated = true;
		}
		return { diff, truncated };
	});
}

async function newFileDiff(cwd: string, file: string, limit: number): Promise<string> {
	const header = `diff --git a/${file} b/${file}\nnew file\n--- /dev/null\n+++ b/${file}\n`;
	try {
		const path = join(cwd, file);
		const info = await lstat(path);
		if (!info.isFile()) return `${header}(not a regular file)\n`;
		const handle = await open(path, "r");
		try {
			const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(info.size, limit)), 0, Math.min(info.size, limit), 0);
			const data = buffer.subarray(0, bytesRead);
			if (data.subarray(0, 8000).includes(0)) return `${header}Binary file (${info.size} bytes)\n`;
			if (!bytesRead) return header;
			const lines = data.toString().split("\n");
			const ended = lines.at(-1) === "" && lines.pop() !== undefined;
			return `${header}@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}\n`).join("")}${ended ? "" : "\\ No newline at end of file\n"}`;
		} finally {
			await handle.close();
		}
	} catch {
		return `${header}(unreadable)\n`;
	}
}

/** Files under `cwd`: what git doesn't ignore, else a bounded walk that skips hidden and dependency folders. */
export async function listFiles(cwd: string): Promise<string[]> {
	const listed = await withoutConfig(cwd, (git) => git(["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."])).catch(() => undefined);
	if (listed?.ok && listed.stdout) return [...new Set(listed.stdout.split("\0").filter(Boolean))];
	const files: string[] = [];
	const queue = [""];
	const until = Date.now() + 2000;
	while (queue.length && files.length < 20_000 && Date.now() < until) {
		const dir = queue.shift()!;
		const entries = await readdir(join(cwd, dir), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			if (entry.isDirectory()) queue.push(`${dir}${entry.name}/`);
			else if (entry.isFile()) files.push(dir + entry.name);
		}
	}
	return files;
}

/** Best matches first: name starts with the query, name contains it, path contains it, letters in order. */
export function rankFiles(files: string[], query: string, limit = 50): string[] {
	const q = query.toLowerCase();
	const paths = new Set<string>();
	for (const file of files) {
		for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) paths.add(file.slice(0, i + 1));
		paths.add(file);
	}
	const score = (path: string): number => {
		const p = path.toLowerCase();
		const name = basename(p);
		if (!q || name.startsWith(q)) return 0;
		if (name.includes(q)) return 1;
		if (p.includes(q)) return 2;
		let at = -1;
		for (const c of q) if ((at = p.indexOf(c, at + 1)) < 0) return -1;
		return 3;
	};
	return [...paths]
		.map((path) => ({ path, rank: score(path) }))
		.filter((e) => e.rank >= 0)
		.sort((a, b) => a.rank - b.rank || a.path.split("/").length - b.path.split("/").length || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))
		.slice(0, limit)
		.map((e) => e.path);
}

// ---------------------------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------------------------

/** What outlives the extension instance: Pi makes a new one for every /new, /resume, /fork and /reload. */
interface Shared {
	sid: string;
	epoch: number;
	seq: number;
	startedAt: number;
	/** /remote on or off in this process; undefined: as configured. */
	choice?: boolean;
	bridge?: Bridge;
	files: string[];
	/** Answers to requests that did something, for a client that asks again with the same rid. */
	done: Map<string, { at: number; reply: Promise<Reply> }>;
}

type Reply = { ok: boolean; error?: string; data?: unknown };

function shared(): Shared {
	const store = globalThis as any;
	if (!store[SHARED]) {
		const state: Shared = { sid: randomBytes(16).toString("hex"), epoch: 0, seq: 0, startedAt: Date.now(), files: [], done: new Map() };
		store[SHARED] = state;
		process.once("exit", () => remove(state.files)); // also after a crash
	}
	return store[SHARED];
}

interface Binding {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	mode: () => string | undefined;
}
interface Client {
	socket: Socket;
	synced: boolean;
	timer?: NodeJS.Timeout;
}
interface OpenDialog extends Dialog {
	resolve?: (value: unknown) => unknown;
}
/** A message from the phone that Pi has not started on yet. */
interface Expected {
	text: string;
	rid?: string;
	/** Pi expands templates and skills, so the text will differ. */
	expanded: boolean;
	/** Handed to Pi, which has not queued it or started on it yet. */
	sending: boolean;
}
interface Prepared {
	text: string;
	images: { type: "image"; data: string; mimeType: string }[];
	/** How long Pi may take to accept it. */
	wait: number;
}
interface Queued {
	text: string;
	deliver: "steer" | "followUp";
	source: "remote" | "terminal";
	rid?: string;
}

const READ_ONLY = new Set(["resume", "history", "listModels", "listCommands", "complete", "diff"]);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

export class Bridge {
	private state: Shared;
	private bound?: Binding;
	private server?: Server;
	private clients = new Set<Client>();
	private ring: { seq: number; line: string }[] = [];
	private ringBytes = 0;
	private dir = "";
	private closed = false;

	private log = new Transcript();
	private todos: unknown[] = [];
	private dialogs = new Map<string, OpenDialog>();
	private queue: Queued[] = [];
	private expected: Expected[] = [];
	private inputs = 0;
	private sending: Promise<unknown> = Promise.resolve();

	private working = false;
	private compacting = false;
	private failed = false;
	private prompting = false;
	private running = new Map<string, string>();
	private title = "";
	private info: Record<string, unknown> = {};
	private infoKey = "";
	private stateTimer?: NodeJS.Timeout;

	private streamId?: string;
	private delta = "";
	private streamed = 0;
	private deltaTimer?: NodeJS.Timeout;
	private partials = new Map<string, any>();
	private partialTimer?: NodeJS.Timeout;
	private boundWaiters: (() => void)[] = [];
	private fileList?: { at: number; cwd: string; files: Promise<string[]> };

	constructor(state: Shared) {
		this.state = state;
	}

	get hubs() {
		return this.clients.size;
	}

	// --- life cycle ---

	async open(): Promise<void> {
		this.dir = runtimeDir();
		sweep(this.dir);
		const path = join(this.dir, `${this.state.sid}.sock`);
		remove([path]);
		const server = createServer((socket) => this.accept(socket));
		this.server = server;
		this.state.files = [path, join(this.dir, `${this.state.sid}.json`)];
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => {
				server.off("error", reject);
				server.on("error", () => {});
				resolve();
			});
		});
		if (this.closed) return this.close();
		chmodSync(path, 0o600);
		server.unref();
		this.writeInfo();
	}

	/** Safe to call at any time and more than once. */
	close(): void {
		this.closed = true;
		this.unbind();
		for (const client of this.clients) {
			clearTimeout(client.timer);
			client.socket.destroy();
		}
		this.clients.clear();
		this.server?.close();
		this.server = undefined;
		remove(this.state.files);
		this.state.files = [];
	}

	/** Follow a session. Everything known about the previous one is dropped and clients start over. */
	bind(binding: Binding): void {
		this.unbind();
		this.bound = binding;
		this.restart(!binding.ctx.isIdle());
		this.wake();
	}

	wake(): void {
		for (const done of this.boundWaiters.splice(0)) done();
	}

	/** The captured pi and ctx throw from now on. Clients stay connected and wait for the next session. */
	unbind(): void {
		for (const timer of [this.stateTimer, this.deltaTimer, this.partialTimer]) clearTimeout(timer);
		this.stateTimer = this.deltaTimer = this.partialTimer = undefined;
		this.bound = undefined;
	}

	/** As in the terminal: the next prompt after a finished answer hides the list of the work before it. */
	hideOldTodos(message: any): void {
		if (!this.todos.length || !todosAreOld([...(this.need().ctx.sessionManager.getBranch() as any[]), { type: "message", message }])) return;
		this.todos = [];
		this.emit({ k: "todos", todos: this.todos });
	}

	/** Start a new epoch from what the session holds now. */
	private restart(working: boolean): void {
		const { ctx } = this.bound!;
		const branch = ctx.sessionManager.getBranch() as any[];
		this.state.epoch++;
		this.ring = [];
		this.ringBytes = 0;
		this.log = new Transcript();
		this.log.load(branch, working);
		this.todos = todosFrom(branch);
		this.dialogs.clear();
		this.queue = [];
		this.expected = [];
		this.running.clear();
		this.partials.clear();
		this.streamId = undefined;
		this.delta = "";
		this.working = working;
		this.compacting = this.failed = this.prompting = false;
		this.title = oneLine(this.log.items.find((i) => i.role === "user")?.text, 80);
		this.publishInfo(false);
		for (const client of this.clients) if (client.synced) this.greet(client);
	}

	treeChanged(): void {
		if (this.bound) this.restart(this.working);
	}

	// --- to clients ---

	private write(client: Client, line: string): void {
		if (client.socket.destroyed) return;
		client.socket.write(line);
		if (client.socket.writableLength > BACKLOG_BYTES) client.socket.destroy();
	}

	private emit(event: Record<string, unknown>): void {
		const seq = ++this.state.seq;
		const line = `${JSON.stringify({ t: "ev", epoch: this.state.epoch, seq, ...event })}\n`;
		this.ring.push({ seq, line });
		this.ringBytes += line.length;
		while (this.ring.length > RING_EVENTS || this.ringBytes > RING_BYTES) this.ringBytes -= this.ring.shift()!.line.length;
		for (const client of this.clients) if (client.synced) this.write(client, line);
	}

	private item(item: Item): void {
		this.emit({ k: "item", item });
	}

	notice(text: string): void {
		if (this.bound) this.item(this.log.add({ role: "notice", text }));
	}

	private hello(client: Client): void {
		const { epoch, seq } = this.state;
		this.write(client, `${JSON.stringify({ t: "hello", v: VERSION, info: this.info, epoch, seq })}\n`);
	}

	private snapshot(client: Client): void {
		this.flushDelta(); // the text sent here must not come again as a delta
		clearTimeout(client.timer);
		client.synced = true;
		const { epoch, seq } = this.state;
		const { items, more } = this.log.page(SNAPSHOT_ITEMS);
		const dialogs = [...this.dialogs.values()].map(({ resolve: _, ...dialog }) => dialog);
		this.write(client, `${JSON.stringify({ t: "snapshot", epoch, seq, items, more, todos: this.todos, dialogs, queue: this.queue })}\n`);
	}

	private greet(client: Client): void {
		this.hello(client);
		this.snapshot(client);
	}

	private publishInfo(announce = true): void {
		if (!this.bound) return;
		const { pi, ctx } = this.bound;
		const waiting = this.prompting || this.dialogs.size > 0;
		const model = ctx.model;
		const percent = ctx.getContextUsage()?.percent;
		const info = {
			v: VERSION,
			sid: this.state.sid,
			pid: process.pid,
			epoch: this.state.epoch,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			cwd: ctx.cwd,
			name: oneLine(pi.getSessionName()) || null,
			title: oneLine(pi.getSessionName(), 80) || this.title || null,
			model: model ? `${model.provider}/${model.id}` : null,
			thinking: pi.getThinkingLevel(),
			mode: this.bound.mode() ?? null,
			state: waiting ? "waiting" : this.working || this.compacting ? "working" : this.failed ? "error" : "idle",
			tool: this.compacting ? "compact" : ([...this.running.values()].at(-1) ?? null),
			contextPercent: percent == null ? null : Math.round(percent * 10) / 10,
			startedAt: this.state.startedAt,
		};
		const key = JSON.stringify(info);
		if (key === this.infoKey) return;
		this.infoKey = key;
		this.info = { ...info, updatedAt: Date.now() };
		if (announce) this.emit({ k: "state", info: this.info });
		this.writeInfo();
	}

	private writeInfo(): void {
		if (!this.server?.listening) return;
		const file = join(this.dir, `${this.state.sid}.json`);
		const temporary = `${file}.${randomBytes(4).toString("hex")}`;
		try {
			writeFileSync(temporary, JSON.stringify(this.info), { mode: 0o600, flag: "wx" });
			renameSync(temporary, file);
		} catch {
			remove([temporary]); // a full disk must not stop the agent
		}
	}

	/** Publish the state soon; changes that come together are sent once. */
	touch(): void {
		if (!this.bound || this.stateTimer) return;
		this.stateTimer = setTimeout(() => {
			this.stateTimer = undefined;
			try {
				this.publishInfo();
			} catch {
				// the session is being replaced
			}
		}, STATE_MS);
		this.stateTimer.unref();
	}

	// --- from Pi ---

	runStarted(): void {
		this.working = true;
		this.failed = false;
		this.touch();
	}

	runSettled(aborted: boolean): void {
		this.working = false;
		if (aborted) this.failed = false;
		this.running.clear();
		this.dropQueue();
		this.touch();
	}

	setCompacting(on: boolean, text?: string): void {
		this.compacting = on;
		if (text) this.notice(text);
		this.touch();
	}

	/** Input that is about to be queued, or to start a run. */
	input(event: { text: string; source: string; streamingBehavior?: "steer" | "followUp" }): void {
		this.inputs++;
		if (!event.streamingBehavior) return;
		const remote = event.source === "extension" ? this.expected.find((e) => e.sending && e.text === event.text) : undefined;
		this.setQueue([...this.queue, { text: cap(event.text, 2000).text, deliver: event.streamingBehavior, source: remote ? "remote" : "terminal", ...(remote?.rid && { rid: remote.rid }) }]);
		// another extension may have taken the message instead
		setTimeout(() => this.reconcile(), 100).unref();
	}

	/** Pi tells extensions only whether anything is queued: catch up when the user has taken it all back. */
	private reconcile(): void {
		try {
			if (!this.bound || !this.queue.length || this.bound.ctx.hasPendingMessages()) return;
			this.dropQueue();
		} catch {}
	}

	private dropQueue(): void {
		this.setQueue([]);
		this.expected = this.expected.filter((e) => e.sending);
	}

	private setQueue(queue: Queued[]): void {
		if (!queue.length && !this.queue.length) return;
		this.queue = queue;
		this.emit({ k: "queue", queue });
	}

	userMessage(message: any): void {
		const text = textOf(message.content);
		const short = cap(text, 2000).text;
		const queued = this.queue.findIndex((q) => q.text === short);
		let at = this.expected.findIndex((e) => !e.expanded && e.text === text);
		if (at < 0 && (queued < 0 || this.queue[queued].source === "remote")) at = this.expected.findIndex((e) => e.expanded);
		const remote = at >= 0 ? this.expected.splice(at, 1)[0] : undefined;
		if (remote) {
			// Extensions run before the terminal shows the message, so the mark lands right above it.
			this.bound?.pi.appendEntry(MARK, { rid: remote.rid });
		}
		if (queued >= 0) this.setQueue(this.queue.filter((_, i) => i !== queued));
		else setTimeout(() => this.reconcile(), 100).unref();
		if (!this.title) this.title = oneLine(text, 80);
		this.item(this.log.add(userDraft(message, !!remote, remote?.rid)));
		this.touch();
	}

	customMessage(message: any): void {
		if (message.display) this.notice(cap(textOf(message.content)).text);
	}

	assistantStarted(): void {
		this.flushDelta();
		this.streamId = undefined;
		this.streamed = 0;
	}

	assistantDelta(text: string): void {
		if (this.streamed > ITEM_BYTES) return; // the rest comes shortened with the finished message
		this.streamed += Buffer.byteLength(text);
		this.delta += text;
		this.deltaTimer ??= setTimeout(() => this.flushDelta(), DELTA_MS);
		this.deltaTimer.unref();
	}

	private flushDelta(): void {
		clearTimeout(this.deltaTimer);
		this.deltaTimer = undefined;
		const text = this.delta;
		if (!text) return;
		this.delta = "";
		let item = this.log.get(this.streamId);
		if (!item) {
			item = this.log.add({ role: "assistant", text });
			this.streamId = item.id;
			this.item(item);
			return;
		}
		item.text += text;
		this.emit({ k: "delta", id: item.id, text });
	}

	assistantEnded(message: any): void {
		clearTimeout(this.deltaTimer);
		this.deltaTimer = undefined;
		this.delta = "";
		const draft = assistantDraft(message);
		const item = this.log.get(this.streamId);
		if (item) this.item(this.log.update(item.id, draft ?? { role: "assistant", text: item.text }));
		else if (draft) this.item(this.log.add(draft));
		this.streamId = undefined;
		// stopping between two steps makes the next request fail instead of ending it as "aborted"
		const stopped = message.stopReason === "aborted" || !!this.bound?.ctx.signal?.aborted;
		const error = stopped ? undefined : errorNotice(message);
		this.failed = !!error;
		if (error) this.item(this.log.add(error));
		else if (stopped) this.notice("Stopped.");
		this.touch();
	}

	toolStarted(callId: string, name: string, args: unknown): void {
		this.running.set(callId, name);
		this.item(this.log.startTool(callId, name, args));
		this.touch();
	}

	toolUpdated(callId: string, name: string, partial: unknown): void {
		this.partials.set(callId, { name, partial });
		this.partialTimer ??= setTimeout(() => {
			this.partialTimer = undefined;
			for (const [id, p] of this.partials) if (this.running.has(id)) this.item(this.log.setTool(id, p.name, "running", p.partial));
			this.partials.clear();
		}, TOOL_UPDATE_MS);
		this.partialTimer.unref();
	}

	toolEnded(callId: string, name: string, result: any, isError: boolean, durationMs?: number): void {
		this.partials.delete(callId);
		this.running.delete(callId);
		this.item(this.log.setTool(callId, name, isError ? "error" : "ok", result, durationMs));
		if (name === "todo" && !isError && Array.isArray(result?.details?.todos)) {
			this.todos = result.details.todos;
			this.emit({ k: "todos", todos: this.todos });
		}
		this.touch();
	}

	// --- dialogs ---

	/** From oppi's own extensions, over pi.events: see "oppi:dialog" in the contract. */
	openDialog(data: any): void {
		if (!this.bound || !data || typeof data.resolve !== "function" || !["select", "input", "confirm"].includes(data.kind)) return;
		const dialog: OpenDialog = {
			id: String(data.id),
			kind: data.kind,
			title: cap(stripVTControlCharacters(String(data.title ?? "")), 2000).text,
			...(data.detail && { detail: cap(stripVTControlCharacters(String(data.detail))).text }),
			...(data.kind === "select" && { options: (data.options ?? []).map(String) }),
			resolve: data.resolve,
		};
		for (const id of this.dialogs.keys()) if (this.dialogs.get(id)!.local) this.endDialog(id);
		this.dialogs.set(dialog.id, dialog);
		const { resolve: _, ...shown } = dialog;
		this.emit({ k: "dialog", dialog: shown });
		this.touch();
	}

	endDialog(id: string): void {
		if (!this.dialogs.delete(id)) return;
		this.emit({ k: "dialog_end", id });
		this.touch();
		if (this.prompting) setTimeout(() => this.showLocalPrompt(), 100).unref();
	}

	/**
	 * Pi waits for an answer in the terminal. Its title may come from any extension and can hold anything
	 * (a password prompt, a secret), so for dialogs we were not told about only the fact is passed on.
	 */
	promptStarted(): void {
		this.prompting = true;
		this.showLocalPrompt();
		this.touch();
	}

	promptEnded(): void {
		this.prompting = false;
		for (const [id, dialog] of this.dialogs) if (dialog.local) this.endDialog(id);
		this.touch();
	}

	private showLocalPrompt(): void {
		if (!this.bound || !this.prompting || this.dialogs.size) return;
		// a select without options: a client that doesn't know "local" shows no way to answer
		const dialog: Dialog = { id: `local-${randomBytes(4).toString("hex")}`, kind: "select", title: "Waiting for you in the terminal", options: [], local: true };
		this.dialogs.set(dialog.id, dialog);
		this.emit({ k: "dialog", dialog });
	}

	private answer(id: unknown, value: unknown): void {
		const dialog = this.dialogs.get(String(id));
		if (!dialog) throw new Error("That question was already answered or closed.");
		if (!dialog.resolve) throw new Error("This one can only be answered in the terminal.");
		if (dialog.kind === "confirm" ? typeof value !== "boolean" : typeof value !== "string") throw new Error("Not a valid answer.");
		if (dialog.kind === "select" && !dialog.options?.includes(value as string)) throw new Error("Not one of the options.");
		if (dialog.kind === "select" && /^bypass\b/i.test(value as string)) throw new Error("Bypass mode can only be set in the terminal.");
		const answer = dialog.kind === "input" ? clean((value as string).slice(0, 20_000)) : value;
		if (dialog.resolve(answer) === false) throw new Error("That question was already answered or closed.");
		this.tell(`answered "${oneLine(dialog.title, 100)}" with "${oneLine(answer, 100)}"`);
		this.endDialog(dialog.id);
	}

	// --- from clients ---

	private accept(socket: Socket): void {
		if (this.closed || this.clients.size >= MAX_CLIENTS) return void socket.destroy();
		const client: Client = { socket, synced: false };
		this.clients.add(client);
		socket.unref();
		let buffered: Buffer[] = [];
		let size = 0;
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			clearTimeout(client.timer);
			this.clients.delete(client);
		});
		socket.on("data", (chunk: Buffer) => {
			let rest = chunk;
			for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
				const line = Buffer.concat([...buffered, rest.subarray(0, end)]).toString();
				buffered = [];
				size = 0;
				rest = rest.subarray(end + 1);
				if (line.trim()) this.receive(client, line);
				if (socket.destroyed) return;
			}
			size += rest.length;
			if (size > LINE_BYTES) return void socket.destroy();
			if (rest.length) buffered.push(rest);
		});
		this.hello(client);
		// a client that comes back asks for what it missed first; anyone else gets the snapshot
		client.timer = setTimeout(() => !client.synced && this.snapshot(client), RESUME_WAIT_MS);
		client.timer.unref();
	}

	private receive(client: Client, line: string): void {
		let request: any;
		try {
			request = JSON.parse(line);
		} catch {}
		const rid = request?.rid;
		if (typeof rid !== "string" || !rid || rid.length > 200) return void client.socket.destroy();
		const respond = (reply: Reply) => this.write(client, `${JSON.stringify({ t: "res", rid, ...reply })}\n`);
		if (request.op === "resume") return this.resume(client, request, respond);
		if (!client.synced) this.snapshot(client);
		void this.handle(request).then(respond);
	}

	private resume(client: Client, { epoch, seq }: any, respond: (reply: Reply) => void): void {
		this.flushDelta();
		const first = this.ring[0]?.seq ?? this.state.seq + 1;
		const replay = epoch === this.state.epoch && Number.isInteger(seq) && seq <= this.state.seq && seq >= first - 1;
		respond({ ok: true, data: { replay } });
		if (!replay) return this.snapshot(client); // no second hello, which could make a client ask again
		clearTimeout(client.timer);
		client.synced = true;
		for (const event of this.ring) if (event.seq > seq) this.write(client, event.line);
	}

	/** One reply per request. What changes something is done once per rid, however often it is asked for. */
	handle(request: any): Promise<Reply> {
		const attempt = async (): Promise<Reply> => {
			try {
				return { ok: true, data: await this.perform(request) };
			} catch (error: any) {
				return { ok: false, error: String(error?.message ?? error) };
			}
		};
		if (READ_ONLY.has(request.op)) return attempt();
		const { done } = this.state;
		for (const [rid, entry] of done) {
			if (Date.now() - entry.at < DEDUPE_MS) break;
			done.delete(rid);
		}
		const known = done.get(request.rid);
		if (known) return known.reply;
		const reply = attempt();
		done.set(request.rid, { at: Date.now(), reply });
		// nothing was done, so the same request may be tried again
		void reply.then((r) => !r.ok && done.delete(request.rid));
		return reply;
	}

	private need(): Binding {
		if (!this.bound) throw new Error("The session is changing; try again in a moment.");
		return this.bound;
	}

	/** Say in the terminal what the phone did. */
	private tell(what: string): void {
		try {
			this.bound?.ctx.ui.notify(`📱 From your phone: ${what}`, "info");
		} catch {}
	}

	private async perform(request: any): Promise<unknown> {
		const { pi, ctx } = this.need();
		switch (request.op) {
			case "history":
				return this.log.page(Math.min(Math.max(1, Number(request.limit) || 50), SNAPSHOT_ITEMS), request.beforeId === undefined ? undefined : String(request.beforeId));
			case "send":
				return this.send(request);
			case "stop": {
				if (ctx.isIdle()) return { stopped: false };
				const queued = this.queue.length;
				ctx.abort();
				this.tell("stop");
				// Pi puts them back into the terminal's editor
				if (queued) this.notice("Messages that were still queued were moved to the terminal's input box and not sent.");
				return { stopped: true };
			}
			case "answer":
				return this.answer(request.dialogId, request.value);
			case "setMode":
				return this.setMode(String(request.mode));
			case "setModel": {
				const model = ctx.modelRegistry.find(String(request.provider), String(request.id));
				if (!model) throw new Error("Unknown model.");
				if (!(await pi.setModel(model))) throw new Error(`No API key for ${model.provider}. Run /setup in the terminal.`);
				this.tell(`model ${oneLine(model.id)}`);
				this.touch();
				return;
			}
			case "setThinking":
				if (!THINKING.includes(request.level)) throw new Error("Unknown thinking level.");
				pi.setThinkingLevel(request.level);
				this.tell(`thinking ${request.level}`);
				this.touch();
				return { level: pi.getThinkingLevel() };
			case "listModels": {
				const scoped = new Set(ctx.scopedModels.map((s: any) => `${s.model.provider}/${s.model.id}`));
				return {
					thinking: pi.getThinkingLevel(),
					models: ctx.modelRegistry.getAvailable().map((m) => ({
						provider: m.provider,
						id: m.id,
						name: m.name,
						reasoning: !!m.reasoning,
						images: m.input.includes("image"),
						contextWindow: m.contextWindow,
						scoped: scoped.has(`${m.provider}/${m.id}`),
						current: m.provider === ctx.model?.provider && m.id === ctx.model?.id,
					})),
				};
			}
			case "listCommands":
				return { commands: this.commands() };
			case "command":
				return this.command(String(request.text ?? ""), request.rid);
			case "compact":
				return this.compact(request.instructions);
			case "newSession":
				return this.newSession();
			case "rename": {
				const name = oneLine(request.name, 100);
				if (!name) throw new Error("The name is empty.");
				pi.setSessionName(name);
				this.tell(`renamed to "${name}"`);
				this.touch();
				return;
			}
			case "complete": {
				const query = String(request.query ?? "").slice(0, 200);
				if (!this.fileList || this.fileList.cwd !== ctx.cwd || Date.now() - this.fileList.at > 5000) this.fileList = { at: Date.now(), cwd: ctx.cwd, files: listFiles(ctx.cwd) };
				return { files: rankFiles(await this.fileList.files, query) };
			}
			case "diff":
				return workingDiff(ctx.cwd);
			default:
				throw new Error("Unknown request.");
		}
	}

	private async send(request: any): Promise<unknown> {
		const text = typeof request.text === "string" ? clean(request.text).trim() : "";
		if (text.length > 100_000) throw new Error("The message is too long.");
		const files = checkUploads(request.files, uploadDir(this.state.sid));
		if (!text && !files.length) throw new Error("The message is empty.");
		const prepare = async (): Promise<Prepared> => {
			// attach.ts expands @mentions and attaches the files; it sets `handled` before emit() returns
			const event = { text: text || "See the attached files.", ...(files.length && { files }), handled: false };
			this.need().pi.events.emit("oppi:user-message", event);
			if (event.handled) return { text: event.text, images: [], wait: ATTACH_MS };
			const images: Prepared["images"] = [];
			if (this.need().ctx.model?.input.includes("image")) {
				for (const file of files) {
					const type = await detectSupportedImageMimeTypeFromFile(file).catch(() => null);
					const image = type && (await resizeImage(await readFile(file), type).catch(() => null));
					if (image) images.push({ type: "image", data: image.data, mimeType: image.mimeType });
				}
			}
			const list = files.length ? `Attached files:\n${files.join("\n")}` : "";
			return { text: [text, list].filter(Boolean).join("\n\n"), images, wait: ACCEPT_MS };
		};
		return this.deliver(prepare, request.deliver === "followUp" ? "followUp" : "steer", false, request.rid);
	}

	/**
	 * Hand a message to Pi and find out whether it took it: pi.sendUserMessage() returns nothing, and
	 * reports a missing key or the like only in the terminal. One at a time, as a second message sent while the
	 * first one is starting a run would be refused.
	 */
	private deliver(prepare: () => Promise<Prepared>, deliver: "steer" | "followUp", expand: boolean, rid?: string): Promise<unknown> {
		const task = this.sending.then(async () => {
			if (!this.need().ctx.model) throw new Error("No model is selected. Run /setup in the terminal.");
			const { text, images, wait: patience } = await prepare();
			const started = this.need();
			const { pi, ctx } = started;
			if (this.compacting) throw new Error("oppi is compacting the context; try again when it is done.");
			const busy = !ctx.isIdle();
			const expected: Expected = { text, rid, expanded: expand, sending: true };
			this.expected.push(expected);
			const before = this.inputs;
			// deliverAs only counts while the agent works, and it may start or finish at any moment
			pi.sendUserMessage(images.length ? [{ type: "text", text }, ...images] : text, { deliverAs: deliver, ...(expand && { expandPromptTemplates: true }) });
			if (busy) this.tell(`message queued: ${oneLine(text, 100)}`);
			const sent = Date.now();
			let until = sent + patience;
			try {
				while (Date.now() < until) {
					await wait(10);
					if (this.need() !== started) throw new Error("The session changed before oppi took the message.");
					if (!this.expected.includes(expected)) return { queued: false };
					const current = this.need();
					if (!busy && !current.ctx.isIdle()) return { queued: false };
					if (busy && this.inputs > before) return { queued: true };
					// A question, such as which provider to use, may come before the message is taken.
					if (this.prompting || this.dialogs.size) {
						if (Date.now() - sent > QUESTION_MS) throw new Error("A question has been waiting for too long. Answer it, then send the message again.");
						until = Math.max(until, Date.now() + ACCEPT_MS); // time to go on once it is answered
					}
				}
			} finally {
				expected.sending = false;
			}
			this.expected = this.expected.filter((e) => e !== expected);
			throw new Error("oppi did not take the message. The terminal shows why.");
		});
		this.sending = task.catch(() => {});
		return task;
	}

	private setMode(mode: string): Promise<unknown> {
		if (!REMOTE_MODES.includes(mode)) throw new Error(mode === "bypass" ? "Bypass mode can only be set in the terminal." : "Unknown mode.");
		const { pi } = this.need();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("The permission modes are not available in this session.")), 2000);
			pi.events.emit("oppi:set-mode", {
				mode,
				done: (ok: boolean, error?: string) => {
					clearTimeout(timer);
					if (!ok) return reject(new Error(error || "The mode was not changed."));
					this.tell(`mode ${mode}`);
					this.touch();
					resolve(undefined);
				},
			});
		});
	}

	/**
	 * What command{} runs. Of the extension commands only /init: others may ask in the terminal, and
	 * /permissions, or /plan switching back to the mode before it, could turn on bypass mode.
	 */
	private commands(): { name: string; description?: string; source: string }[] {
		const own = [
			{ name: "new", description: "Start a new session", source: "builtin" },
			{ name: "compact", description: "Summarize the conversation to free context", source: "builtin" },
			{ name: "name", description: "Rename the session", source: "builtin" },
			{ name: "plan", description: "Plan mode: read-only until you approve a plan", source: "builtin" },
		];
		const all = this.need().pi.getCommands();
		const extension = new Set(all.filter((c) => c.source === "extension").map((c) => c.name));
		const taken = new Set(own.map((c) => c.name));
		const others = all.filter((c) => !taken.has(c.name) && (c.source === "extension" ? c.name === "init" : !extension.has(c.name)));
		return [...own, ...others.map(({ name, description, source }) => ({ name, description, source }))];
	}

	private async command(input: string, rid?: string): Promise<unknown> {
		const [, name, rest] = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(clean(input).trim()) ?? [];
		const args = (rest ?? "").trim();
		const command = this.commands().find((c) => c.name === name);
		if (!command) throw new Error(`${name ? `/${name}` : "That"} can't be run from the phone.`);
		switch (command.name) {
			case "new":
				return this.newSession();
			case "compact":
				return this.compact(args);
			case "name":
				return this.perform({ op: "rename", name: args });
			case "plan":
				return this.setMode("plan");
		}
		const text = args ? `/${name} ${args}` : `/${name}`;
		if (command.source !== "extension") return this.deliver(async () => ({ text, images: [], wait: ACCEPT_MS }), "followUp", true, rid);
		const { pi, ctx } = this.need();
		if (!ctx.model) throw new Error("No model is selected. Run /setup in the terminal.");
		this.tell(text);
		pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: true });
		return undefined;
	}

	private compact(instructions: unknown): void {
		const { ctx } = this.need();
		if (!ctx.isIdle()) throw new Error("oppi is working. Stop it first, or wait until it is done.");
		this.tell("compact");
		const customInstructions = typeof instructions === "string" ? clean(instructions).trim().slice(0, 4000) : "";
		// the outcome is reported by the session_compact events; before those, only through onError
		ctx.compact({ ...(customInstructions && { customInstructions }), onError: () => this.setCompacting(false) });
	}

	/** Only a command may replace the session, so this goes through our own /remote command. */
	private async newSession(): Promise<unknown> {
		const { pi, ctx } = this.need();
		if (!ctx.isIdle() || this.prompting || this.dialogs.size) throw new Error("oppi is working. Stop it first, or wait until it is done.");
		const { epoch } = this.state;
		let timer: NodeJS.Timeout | undefined;
		const bound = new Promise<void>((resolve, reject) => {
			this.boundWaiters.push(resolve);
			timer = setTimeout(() => reject(new Error("The new session did not start. The terminal may show why.")), 20_000);
		});
		pi.sendUserMessage("/remote new-session", { expandPromptTemplates: true });
		await bound.finally(() => clearTimeout(timer));
		if (this.state.epoch === epoch) throw new Error("The new session was cancelled in the terminal.");
		this.tell("new session");
		return { epoch: this.state.epoch, previousEpoch: epoch };
	}
}

// ---------------------------------------------------------------------------------------------

/** Is `oppi remote` running? It leaves its pid in hub.json. */
function serverRuns(): boolean {
	try {
		const { pid } = JSON.parse(readFileSync(join(getAgentDir(), "oppi-remote", "hub.json"), "utf8"));
		return Number.isInteger(pid) && pid > 1 && process.kill(pid, 0);
	} catch {
		return false;
	}
}

const HUB_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "remote", "cli.mjs");

/** What `oppi remote pair` prints. It may keep waiting for the phone, so it gets a few seconds. */
function pairOutput(): Promise<string | undefined> {
	if (!existsSync(HUB_CLI)) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		let output = "";
		const child = spawn(process.execPath, [HUB_CLI, "pair"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FORCE_COLOR: "1" } }); // black on white in any theme
		const finish = () => {
			clearTimeout(timer);
			resolve(output.trim() || undefined);
		};
		const timer = setTimeout(() => {
			child.kill();
			finish();
		}, 5000);
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output = (output + data).slice(0, 20_000)));
		child.on("error", finish);
		child.on("close", finish);
	});
}

export default function oppiRemote(pi: ExtensionAPI) {
	let mode: string | undefined;
	let current: ExtensionContext | undefined;
	const bridge = () => (current ? shared().bridge : undefined);

	/** A handler that does nothing while the bridge is off, and never fails or delays the agent. */
	const observe = (name: string, handler: (bridge: Bridge, event: any) => void) =>
		(pi.on as any)(name, (event: any) => {
			const active = bridge();
			if (!active) return;
			try {
				handler(active, event);
			} catch {
				// a view of the session is not worth breaking it for
			}
		});

	const showStatus = (ctx: ExtensionContext) => ctx.ui.setStatus("remote", shared().bridge ? "📱 remote" : undefined);

	async function start(ctx: ExtensionContext): Promise<void> {
		const state = shared();
		if (!state.bridge) {
			const created = new Bridge(state);
			state.bridge = created;
			try {
				created.bind({ pi, ctx, mode: () => mode });
				await created.open();
			} catch (error) {
				created.close();
				if (state.bridge === created) state.bridge = undefined;
				throw error;
			}
		} else state.bridge.bind({ pi, ctx, mode: () => mode });
		showStatus(ctx);
	}

	function stop(): void {
		const state = shared();
		state.bridge?.close();
		state.bridge = undefined;
	}

	const statusText = () => {
		const active = shared().bridge;
		if (!active) return `Remote is off for this session.${enabledInConfig() ? "" : " /remote turns it on."}`;
		// the server only connects to a session that a phone looks at
		const server = active.hubs ? "a phone is connected." : serverRuns() ? "the oppi remote server is running, and no phone has this session open." : "waiting for the oppi remote server (run `oppi remote` in another terminal).";
		return `Remote is on: ${server} /remote off stops it.`;
	};

	const pairText = async () => (await pairOutput()) ?? "To connect a phone, run in another terminal: oppi remote pair";

	async function command(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const state = shared();
		switch (args.trim()) {
			case "new-session": // from Bridge.newSession()
				if (state.bridge && (await ctx.newSession()).cancelled) state.bridge.wake();
				return;
			case "off":
				state.choice = false;
				stop();
				showStatus(ctx);
				return ctx.ui.notify(statusText(), "info");
			case "status":
				return ctx.ui.notify(statusText(), "info");
			case "":
			case "on":
			case "pair": {
				const already = !!state.bridge;
				state.choice = true;
				if (!already) {
					try {
						await start(ctx);
					} catch (error: any) {
						state.choice = undefined;
						return ctx.ui.notify(`Remote could not start: ${error?.message ?? error}`, "error");
					}
				}
				// one notification: Pi replaces the previous one
				const pairing = !already || args.trim() === "pair" ? `\n\n${await pairText()}` : "";
				return ctx.ui.notify(statusText() + pairing, "info");
			}
			default:
				return ctx.ui.notify("Use /remote [on|off|status|pair].", "warning");
		}
	}

	pi.registerEntryRenderer(MARK, (_entry, _options, theme) => new Text(theme.fg("accent", "📱 From your phone"), 1, 0));

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		current = ctx;
		pi.registerCommand("remote", {
			description: "Follow and steer this session from your phone (on, off, status, pair)",
			getArgumentCompletions: (prefix) => ["on", "off", "status", "pair"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
			handler: command,
		});
		if (!(shared().choice ?? enabledInConfig())) return;
		try {
			await start(ctx);
		} catch (error: any) {
			ctx.ui.notify(`Remote could not start: ${error?.message ?? error}`, "warning");
		}
	});

	pi.on("session_shutdown", (event) => {
		if (!current) return;
		current = undefined;
		// The clients stay connected while Pi swaps sessions. After /reload the new code opens its own bridge.
		if (event.reason === "quit" || event.reason === "reload") stop();
		else shared().bridge?.unbind();
	});

	// sent by permissions.ts, also before the bridge is on
	pi.events.on("oppi:mode", (data: any) => {
		mode = data?.mode;
		bridge()?.touch();
	});
	pi.events.on("oppi:dialog", (data) => bridge()?.openDialog(data));
	pi.events.on("oppi:dialog_end", (data: any) => bridge()?.endDialog(String(data?.id)));

	observe("agent_start", (b) => b.runStarted());
	observe("agent_settled", (b, event) => b.runSettled(!!event.aborted));
	observe("input", (b, event) => b.input(event));
	observe("message_start", (b, { message }) => {
		if (message.role === "user") {
			b.userMessage(message);
			b.hideOldTodos(message);
		}
		else if (message.role === "custom") b.customMessage(message);
		else if (message.role === "assistant") b.assistantStarted();
	});
	observe("message_update", (b, { assistantMessageEvent: e }) => {
		if (e?.type === "text_delta") b.assistantDelta(e.delta);
	});
	observe("message_end", (b, { message }) => {
		if (message.role === "assistant") b.assistantEnded(message);
	});
	// calls that a tool makes itself are not part of the transcript
	observe("tool_execution_start", (b, e) => !e.parentToolCallId && b.toolStarted(e.toolCallId, e.toolName, e.args));
	observe("tool_execution_update", (b, e) => !e.parentToolCallId && b.toolUpdated(e.toolCallId, e.toolName, e.partialResult));
	observe("tool_execution_end", (b, e) => !e.parentToolCallId && b.toolEnded(e.toolCallId, e.toolName, e.result, e.isError, e.durationMs));
	observe("user_bash", (b, e) => b.notice(`Command run in the terminal: ${oneLine(e.command, 500)}`));
	observe("ui_prompt_start", (b) => b.promptStarted());
	observe("ui_prompt_end", (b) => b.promptEnded());
	observe("session_before_compact", (b) => b.setCompacting(true));
	observe("session_compact", (b) => b.setCompacting(false, "Context compacted."));
	observe("session_compact_failed", (b, e) => b.setCompacting(false, e.aborted ? "Compaction stopped." : (e.errorMessage ?? "Compaction failed.")));
	observe("session_tree", (b) => b.treeChanged());
	for (const name of ["model_select", "thinking_level_select", "session_info_changed", "turn_end"]) observe(name, (b) => b.touch());
}
