/**
 * /rewind: checkpoints for Pi's edit and write tools (TUI only).
 *
 * Before every edit/write call the target file's state (content, or "did not exist") is saved, grouped
 * by the user prompt that led to it. `/rewind` restores the files, the conversation, or both, to the
 * moment a prompt was sent, and can undo every earlier restore. Changes made by bash or other tools are
 * not tracked. Other extensions open the same picker with pi.events.emit("oppi:open-rewind", { ctx }).
 *
 * Snapshots live outside the repository, in <agent dir>/oppi-rewind/<session id>/ (0700 dirs, 0600 files):
 *   log.jsonl          append-only events; their order, never their timestamps, decides what a rewind covers
 *   blobs/<sha256>     file contents
 *   oppi-rewind.json   marks the directory as ours; holds the fork point and the expiry date
 *   pid-<n>            an oppi process using the session
 * Sessions untouched for 30 days are marked, and removed when still untouched a week later.
 *
 * Settings (environment): OPPI_REWIND_DIR (a relative path is taken from the agent directory),
 * OPPI_REWIND_MAX_FILE_BYTES (default 5 MB), OPPI_REWIND_MAX_TOTAL_BYTES (per session, default 200 MB).
 */
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	chownSync,
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { physicalPath } from "./permissions.ts";
import { asTyped } from "./ui.ts";

const DAY = 24 * 3600 * 1000;
const PRUNE_AFTER_MS = 30 * DAY;
/** A wrong clock must stay wrong this long, across starts, before it can cost anyone a backup. */
const PRUNE_GRACE_MS = 7 * DAY;
const BASH_NOTE = "Only edit/write changes are tracked; changes made by bash are not restored.";

export type State = { k: "absent" } | { k: "file"; h: string; m: number } | { k: "other"; why: string };

export interface Before {
	t: "before";
	id: string;
	/** for people reading the log; never used to decide anything */
	ts: number;
	/** prompt the call answers; for a restore, the prompt restored to (null: an undo) */
	entry: string | null;
	/** newest prompt of the session at that moment: places the event among the prompts (absent in old logs) */
	last?: string | null;
	/** path as the agent gave it, made absolute */
	lex: string;
	/** where a write to it lands (symlinks resolved) */
	path: string;
	state: State;
	/** dev:inode, when the file has several hard links */
	ino?: string;
	/** the file's group, when it is not the user's own */
	gid?: number;
	/** modes of the directories leading to an existing file, innermost first */
	dirs?: [string, number][];
	/** parent directories that did not exist yet */
	newDirs?: string[];
	/** set on the events a restore writes */
	batch?: string;
	/** session directory holding the blobs (filled in when loading) */
	dir?: string;
}
export type LogEvent = Before | { t: "after"; id: string; ts: number; path: string; state: State };

export interface Limits {
	maxFile: number;
	maxTotal: number;
}

export interface PlanItem {
	path: string;
	lex: string;
	current: State;
	target: State;
	blobDir: string;
	newDirs: string[];
	dirs: [string, number][];
	gid?: number;
	/** changed by something other than edit/write since the point being restored */
	external: boolean;
	/** changed again after the events being undone */
	later: boolean;
	/** set when this file cannot be restored */
	blocked?: string;
}

const envNum = (name: string, fallback: number) => {
	const v = Number(process.env[name]);
	return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const defaultLimits = (): Limits => ({
	maxFile: envNum("OPPI_REWIND_MAX_FILE_BYTES", 5 * 1024 * 1024),
	maxTotal: envNum("OPPI_REWIND_MAX_TOTAL_BYTES", 200 * 1024 * 1024),
});

const errorText = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;

export function storeRoot(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	const set = process.env.OPPI_REWIND_DIR;
	if (!set) return resolve(agentDir, "oppi-rewind");
	return set === "~" || set.startsWith("~/") ? join(homedir(), set.slice(1)) : resolve(agentDir, set);
}

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------

/** Same resolution as Pi's edit/write tools. */
export function toAbsolute(path: string, cwd: string): string {
	let p = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
	else if (p.startsWith("file://")) p = fileURLToPath(p);
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/** Where a write to `path` lands: every symlink followed, dangling ones included. */
export function realTarget(path: string): string {
	try {
		return physicalPath(path);
	} catch {
		return path; // a loop or an unsearchable directory: readState reports it
	}
}

/** A symlink target that is not UTF-8 cannot be named as a string: `path` would be some other file. */
function lossy(lex: string, path: string): boolean {
	if (path.includes("\uFFFD") && !lex.includes("\uFFFD")) return true;
	try {
		return !realpathSync(lex, { encoding: "buffer" }).equals(Buffer.from(realpathSync(lex)));
	} catch {
		return false;
	}
}

const inside = (path: string, root: string) => {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

// ---------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------

const MARKER = "oppi-rewind.json";
const HASH = /^[0-9a-f]{64}$/;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${n} bytes`);
const blobPath = (dir: string, hash: string) => join(dir, "blobs", hash);

interface Current {
	state: State;
	data?: Buffer;
	/** dev:inode when it has several hard links */
	ino?: string;
	gid?: number;
}

/** Current state of a file, with its content when it is a regular file within the size cap. Never follows a final symlink. */
export function readState(path: string, maxFile: number): Current {
	try {
		const st = lstatSync(path);
		if (st.isSymbolicLink()) return { state: { k: "other", why: "is a symlink" } };
		if (!st.isFile()) return { state: { k: "other", why: "not a regular file" } };
		const ino = st.nlink > 1 ? `${st.dev}:${st.ino}` : undefined;
		if (st.size > maxFile) return { state: { k: "other", why: `too large to snapshot (${mb(st.size)}, limit ${mb(maxFile)})` }, ino };
		const data = readFileSync(path);
		return { state: { k: "file", h: sha(data), m: st.mode & 0o7777 }, data, ino, gid: st.gid };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// only a missing file is "absent": restoring to "absent" deletes
		if (code === "ENOENT" || code === "ENOTDIR") return { state: { k: "absent" } };
		return { state: { k: "other", why: `unreadable (${code ?? "error"})` } };
	}
}

export const same = (a: State, b: State) => a.k !== "other" && a.k === b.k && (a.k !== "file" || a.h === (b as { h: string }).h);

/** What is on disk now, each file read at most once. */
export class Disk {
	private files = new Map<string, Current>();
	private reals = new Map<string, string>();
	private blobs = new Map<string, boolean>();
	private maxFile: number;
	constructor(limits: Limits) {
		this.maxFile = limits.maxFile;
	}
	file(path: string): Current {
		let f = this.files.get(path);
		if (!f) {
			const { state, ino } = readState(path, this.maxFile);
			this.files.set(path, (f = { state, ino }));
		}
		return f;
	}
	real(lex: string): string {
		let r = this.reals.get(lex);
		if (r === undefined) {
			r = realTarget(lex);
			if (lossy(lex, r)) r = "";
			this.reals.set(lex, r);
		}
		return r;
	}
	has(dir: string, hash: string): boolean {
		const file = blobPath(dir, hash);
		let b = this.blobs.get(file);
		if (b === undefined) this.blobs.set(file, (b = existsSync(file)));
		return b;
	}
}

interface Marker {
	"oppi-rewind": 2;
	session: string;
	/** session this one was forked from, and how much of its log existed then (unknown for old forks) */
	parent?: string;
	upto?: number;
	/** first seen untouched for too long, with the log as it was */
	expired?: number;
	log?: string;
}

function readMarker(dir: string): Marker | undefined {
	try {
		if (!lstatSync(join(dir, MARKER)).isFile()) return;
		const m = JSON.parse(readFileSync(join(dir, MARKER), "utf8")) as Marker;
		return m?.["oppi-rewind"] === 2 && m.session === basename(dir) ? m : undefined;
	} catch {
		return undefined;
	}
}

function writeMarker(dir: string, fields: Partial<Marker>) {
	const file = join(dir, MARKER);
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify({ ...readMarker(dir), ...fields, "oppi-rewind": 2, session: basename(dir) }), { mode: 0o600 });
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
}

/** Changes with every start of a process, so a reused pid is not taken for it. Empty where there is no /proc. */
function startOf(pid: number): string {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
	} catch {
		return "";
	}
}

/** Other running processes that have this session open; forgets the ones that are gone. */
function otherProcesses(dir: string): number[] {
	let names: string[];
	try {
		names = readdirSync(dir).filter((n) => /^pid-\d+$/.test(n));
	} catch {
		return [];
	}
	return names.map((n) => Number(n.slice(4))).filter((pid) => {
		if (pid === process.pid) return false;
		try {
			const recorded = readFileSync(join(dir, `pid-${pid}`), "utf8");
			let alive = true;
			try {
				process.kill(pid, 0);
			} catch (error) {
				alive = (error as NodeJS.ErrnoException).code === "EPERM";
			}
			const now = alive ? startOf(pid) : "";
			if (alive && (!recorded || !now || recorded === now)) return true;
			if (readMarker(dir)) unlinkSync(join(dir, `pid-${pid}`));
		} catch {}
		return false;
	});
}

/** Create the session's store. Directories that already exist keep their mode: they may be the user's. */
function ensureDir(dir: string) {
	mkdirSync(join(dir, "blobs"), { recursive: true, mode: 0o700 });
	const me = process.getuid?.();
	for (const d of [dir, join(dir, "blobs")]) {
		const st = lstatSync(d);
		if (!st.isDirectory()) throw new Error(`${d} is not a directory`);
		// in a world-writable root someone else could have put it there to read or replace the snapshots
		if (me && st.uid !== me && statSync(dirname(dir)).mode & 0o002) throw new Error(`${d} belongs to another user`);
	}
	try {
		if (!existsSync(join(dir, MARKER))) writeMarker(dir, {});
		const pid = join(dir, `pid-${process.pid}`);
		const start = startOf(process.pid);
		if (!existsSync(pid) || readFileSync(pid, "utf8") !== start) writeFileSync(pid, start, { mode: 0o600 });
	} catch {} // without them the directory is merely never pruned
}

function blobBytes(dir: string): number {
	try {
		return readdirSync(join(dir, "blobs")).reduce((sum, f) => sum + statSync(blobPath(dir, f)).size, 0);
	} catch {
		return 0;
	}
}

/** Save content; returns false when the session's store is full. */
function saveBlob(dir: string, hash: string, data: Buffer, maxTotal: number): boolean {
	ensureDir(dir);
	const file = blobPath(dir, hash);
	if (existsSync(file) && sha(readFileSync(file)) === hash) return true;
	if (maxTotal !== Number.POSITIVE_INFINITY && blobBytes(dir) + data.length > maxTotal) return false;
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, data, { mode: 0o600 });
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
	return true;
}

/** Events that could not be written (full disk, say). They count in this process and are written before any later event. */
const unwritten = new Map<string, LogEvent[]>();

/** Append to the log, after anything still waiting. Throws when that fails; `keep` then holds the event back for later. */
export function appendEvent(dir: string, event?: LogEvent, keep = false) {
	const events = [...(unwritten.get(dir) ?? []), ...(event ? [event] : [])];
	if (!events.length) return;
	try {
		ensureDir(dir);
		// a leading newline keeps this record readable after a torn earlier write
		appendFileSync(join(dir, "log.jsonl"), `\n${events.map((e) => JSON.stringify(e)).join("\n")}\n`, { mode: 0o600 });
		unwritten.delete(dir);
	} catch (error) {
		if (keep) unwritten.set(dir, events);
		throw error;
	}
}

const isState = (s: any) =>
	s?.k === "absent" || (s?.k === "file" && HASH.test(s.h) && Number.isInteger(s.m)) || (s?.k === "other" && typeof s.why === "string");
const isEvent = (e: any): e is LogEvent =>
	typeof e?.id === "string" &&
	typeof e.path === "string" &&
	isAbsolute(e.path) &&
	isState(e.state) &&
	(e.t === "after" || (e.t === "before" && typeof e.lex === "string" && (e.entry === null || typeof e.entry === "string")));

/** `foreign` counts complete lines that are not ours. */
function parseLog(dir: string, upto?: number): { events: LogEvent[]; foreign: number } {
	const events: LogEvent[] = [];
	let foreign = 0;
	const text = readFileSync(join(dir, "log.jsonl")).subarray(0, upto).toString("utf8");
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const e = JSON.parse(line);
			if (!isEvent(e)) foreign++;
			else events.push(e.t === "before" ? { ...e, dir } : e);
		} catch {
			if (!/^\{"t":"(before|after)",/.test(line) && !'{"t":"before",'.startsWith(line) && !'{"t":"after",'.startsWith(line)) foreign++;
		}
	}
	return { events, foreign };
}

export function loadEvents(dir: string, upto?: number): LogEvent[] {
	let events: LogEvent[] = [];
	try {
		events = parseLog(dir, upto).events;
	} catch {}
	const waiting = upto === undefined ? (unwritten.get(dir) ?? []) : [];
	return [...events, ...waiting.map((e) => (e.t === "before" ? { ...e, dir } : e))];
}

/** Modes of the existing directories above `path`, up to the project, so they can be recreated as they were. */
function dirModes(path: string, root: string): [string, number][] {
	const out: [string, number][] = [];
	for (let d = dirname(path); !inside(root, d) && out.length < 32; d = dirname(d)) {
		try {
			out.push([d, statSync(d).mode & 0o7777]);
		} catch {
			break;
		}
	}
	return out;
}

/**
 * Record a file's state before it changes. For a tool call (no `batch`) this never throws: a snapshot that
 * could not be saved is recorded as such, so that no later one is mistaken for it. For a restore it throws,
 * and the file must be left alone.
 */
export function snapshot(
	dir: string,
	args: { id: string; path: string; cwd: string; entry: string | null; last?: string | null; ts?: number; batch?: string; root?: string },
	limits: Limits,
): Before & { unlogged?: string } {
	const lex = toAbsolute(args.path, args.cwd);
	const path = realTarget(lex);
	const cwd = toAbsolute(args.cwd, process.cwd());
	const root = realTarget(cwd);
	let now: Current;
	if (lossy(lex, path)) now = { state: { k: "other", why: "symlink whose target is not valid UTF-8" } };
	else if ((inside(lex, cwd) || inside(lex, root)) && !inside(path, root)) now = { state: { k: "other", why: "symlink leading outside the project" } };
	else now = readState(path, limits.maxFile);
	let state = now.state;
	if (state.k === "file") {
		try {
			if (!saveBlob(dir, state.h, now.data as Buffer, limits.maxTotal)) {
				state = { k: "other", why: `snapshot store full (limit ${mb(limits.maxTotal)} per session)` };
			}
		} catch (error) {
			if (args.batch) throw error;
			state = { k: "other", why: `its snapshot could not be saved (${errorText(error)})` };
		}
	}
	if (args.batch && state.k === "other") throw new Error(state.why);
	const newDirs: string[] = [];
	for (let d = dirname(path); !existsSync(d) && d !== dirname(d); d = dirname(d)) newDirs.push(d);
	const dirs = state.k === "file" ? dirModes(path, args.root ? realTarget(resolve(args.root)) : root) : [];
	const event: Before = {
		t: "before",
		id: args.id,
		ts: args.ts ?? Date.now(),
		entry: args.entry,
		last: args.last === undefined ? args.entry : args.last,
		lex,
		path,
		state,
		...(now.ino ? { ino: now.ino } : {}),
		...(now.gid !== undefined && now.gid !== process.getgid?.() ? { gid: now.gid } : {}),
		...(dirs.length ? { dirs } : {}),
		...(newDirs.length ? { newDirs } : {}),
		...(args.batch ? { batch: args.batch } : {}),
	};
	try {
		appendEvent(dir, event, !args.batch);
	} catch (error) {
		if (args.batch) throw error;
		return { ...event, dir, unlogged: errorText(error) };
	}
	return { ...event, dir };
}

/** Record how a change left the file. Never throws: returns why it could not be written down, if so. */
export function recordAfter(dir: string, id: string, path: string, limits: Limits): string | undefined {
	try {
		appendEvent(dir, { t: "after", id, ts: Date.now(), path, state: readState(path, limits.maxFile).state }, true);
	} catch (error) {
		return errorText(error);
	}
}

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

/**
 * Where each event falls among the prompts: after prompt number `lo`, and no later than after number `hi`.
 * They differ only when that is unknown: restores logged by older versions, or by another process whose
 * prompts this one has not loaded. The log is in order, so its neighbours bound such an event.
 */
export function positions(events: LogEvent[], order: Map<string, number>): { lo: number[]; hi: number[] } {
	const lo: number[] = [];
	const hi: number[] = [];
	const at = (entry: string | null) => (entry === null ? -1 : order.get(entry));
	let run = -1;
	events.forEach((e, i) => {
		let known: number | undefined = run;
		if (e.t === "before") {
			known = e.last !== undefined ? at(e.last) : e.batch ? undefined : at(e.entry);
			run = Math.max(run, known ?? at(e.entry) ?? -1);
		}
		lo[i] = run;
		hi[i] = known === undefined ? Number.POSITIVE_INFINITY : run;
	});
	let next = Math.max(run, order.size);
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.t === "after") continue;
		if (hi[i] !== Number.POSITIVE_INFINITY) next = lo[i];
		// a restore needs an idle agent, so it came before the prompt whose calls follow it
		else hi[i] = Math.max(lo[i], e.last === undefined ? next - 1 : Math.min(next, order.size - 1));
	}
	return { lo, hi };
}

const outsideCache = new WeakMap<LogEvent[], Set<number>>();

/** Indexes of the snapshots that found a file changed by something other than the calls logged before. */
function changedOutside(events: LogEvent[]): Set<number> {
	const cached = outsideCache.get(events);
	if (cached) return cached;
	const found = new Set<number>();
	/** by path and by inode: the last recorded state, and the state overlapping calls started from */
	const tracks = new Map<string, { known?: State; open: Map<string, State> }>();
	const inos = new Map<string, string | undefined>();
	events.forEach((e, i) => {
		if (e.t === "before") inos.set(e.id, e.ino);
		const ino = inos.get(e.id);
		const seen = [e.path, ...(ino ? [ino] : [])].map((key) => {
			let t = tracks.get(key);
			if (!t) tracks.set(key, (t = { open: new Map() }));
			return t;
		});
		if (e.t === "after") {
			for (const t of seen) {
				t.known = e.state;
				t.open.delete(e.id);
			}
			return;
		}
		const explained = seen.flatMap((t) => [...(t.known ? [t.known] : []), ...t.open.values()]);
		if (explained.length && !explained.some((s) => same(s, e.state))) {
			found.add(i);
			for (const t of seen) t.open.clear(); // whatever they started from is gone
		}
		for (const t of seen) t.open.set(e.id, e.state);
	});
	outsideCache.set(events, found);
	return found;
}

type Select = (e: Before, index: number) => boolean | "unsure";

/**
 * What restoring would do. `select` picks the "before" events in range; each file goes back to the
 * state in its first selected event. Files already in that state, and files that no selected call
 * actually changed (a failed edit, say), are left out; `always` keeps the latter.
 */
export function plan(events: LogEvent[], select: Select, limits: Limits, disk = new Disk(limits), always = false): PlanItem[] {
	interface Call {
		state: State;
		entry: string | null;
		selected: boolean;
	}
	interface Track {
		first?: Before;
		unsure?: string;
		/** state the agent last left the file in */
		known?: State;
		/** calls with no recorded result yet */
		open: Map<string, Call>;
		calls: Map<string, Call>;
		changed: boolean;
		external: boolean;
		later: boolean;
		ino?: string;
	}
	const outside = changedOutside(events);
	const tracks = new Map<string, Track>();
	const firstByIno = new Map<string, Before>();
	const knownByIno = new Map<string, State>();
	events.forEach((event, index) => {
		let t = tracks.get(event.path);
		if (!t) tracks.set(event.path, (t = { open: new Map(), calls: new Map(), changed: false, external: false, later: false }));
		if (event.t === "after") {
			const call = t.calls.get(event.id);
			if (call && !same(call.state, event.state)) {
				if (call.selected) t.changed = true;
				else if (t.first) t.later = true;
			}
			t.known = event.state;
			if (t.ino) knownByIno.set(t.ino, event.state);
			t.open.delete(event.id);
			return;
		}
		t.ino = event.ino;
		// calls never span prompts: one still open from an earlier prompt died with its process
		for (const [id, call] of t.open) {
			if (call.entry === event.entry) continue;
			t.open.delete(id);
			if (call.selected && !same(call.state, event.state)) t.changed = true;
		}
		const selected = select(event, index);
		if (selected) {
			if (!t.first) {
				t.first = event;
				if (selected === "unsure") {
					t.unsure =
						event.last === undefined
							? "restored by an older oppi, which did not record between which prompts"
							: "changed by another oppi process using this session; reopen the session to include it";
				}
				if (event.ino && !firstByIno.has(event.ino)) firstByIno.set(event.ino, event);
			} else if (outside.has(index)) t.external = true;
		}
		const call = { state: event.state, entry: event.entry, selected: !!selected };
		t.open.set(event.id, call);
		t.calls.set(event.id, call);
	});

	const items: PlanItem[] = [];
	/** current inode -> what its names should go back to */
	const linked = new Map<string, PlanItem[]>();
	for (const [path, t] of tracks) {
		if (!t.first) continue;
		const unfinished = [...t.open.values()];
		if (!always && !t.changed && !unfinished.some((c) => c.selected)) continue;
		// names of one file share its history: the first change through any of them holds the original
		const first = (t.first.ino && firstByIno.get(t.first.ino)) || t.first;
		const target = first.state;
		const { state: current, ino } = disk.file(path);
		let external = t.external;
		const known = t.known && ino && ino === t.ino ? (knownByIno.get(ino) ?? t.known) : t.known;
		// a call with no recorded result (crash): anything but its starting state is unexplained
		if (unfinished.length) external ||= !unfinished.some((c) => same(c.state, current));
		else external ||= !known || !same(known, current);
		let blocked: string | undefined;
		if (t.unsure) blocked = t.unsure;
		else if (target.k === "other") blocked = target.why;
		else if (disk.real(t.first.lex) !== path) blocked = "path now leads somewhere else (symlink changed)";
		else if (current.k === "other") blocked = current.why;
		else if (target.k === "file" && !disk.has(first.dir as string, target.h)) blocked = "snapshot is missing";
		const item: PlanItem = {
			path,
			lex: t.first.lex,
			current,
			target,
			blobDir: first.dir as string,
			newDirs: t.first.newDirs ?? [],
			dirs: t.first.dirs ?? [],
			gid: first.gid,
			external,
			later: t.later,
			blocked,
		};
		if (ino) linked.set(ino, [...(linked.get(ino) ?? []), item]);
		if (!same(current, target)) items.push(item);
	}
	for (const group of linked.values()) {
		if (group.every((i) => same(i.target, group[0].target))) continue;
		for (const i of group) i.blocked ??= "now a hard link to another changed file; restoring one would change both";
	}
	const flag = (i: PlanItem) => Number(i.external || i.later);
	return items.sort((a, b) => flag(b) - flag(a) || a.path.localeCompare(b.path));
}

/** Its content is still in the store, even if something else is in the way now. */
const saved = (i: PlanItem, disk: Disk) => i.target.k === "absent" || (i.target.k === "file" && disk.has(i.blobDir, i.target.h));

export interface Version {
	batch?: string;
	/** for a restore: the prompt restored to, or null when it was itself an undo */
	entry: string | null;
	items: PlanItem[];
}

/** Every restore that can still be undone, newest first. Those that changed nothing, or whose files are all back, are left out. */
export function undoable(events: LogEvent[], limits: Limits, disk = new Disk(limits)): Version[] {
	const batches = new Map<string, string | null>();
	for (const e of events) if (e.t === "before" && e.batch) batches.set(e.batch, e.entry);
	const out: Version[] = [];
	const seen = new Set<string>();
	for (const [batch, entry] of [...batches].reverse()) {
		const items = plan(events, (e) => e.batch === batch, limits, disk);
		if (!items.some((i) => saved(i, disk))) continue;
		const key = JSON.stringify(items.map((i) => [i.path, i.target.k === "file" ? i.target.h : ""]).sort());
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ batch, entry, items });
	}
	return out;
}

/**
 * Versions no prompt leads to: someone changed a file while the agent was working on a prompt (or another
 * process worked on its own prompt), and the agent then wrote over it. Newest first, as event indexes.
 */
export function overwritten(events: LogEvent[], order: Map<string, number>, disk: Disk): number[] {
	const outside = changedOutside(events);
	const { lo, hi } = positions(events, order);
	const reached = new Set<string>();
	/** prompts up to this one are blocked by an event of unknown position */
	const murky = new Map<string, number>();
	/** prompt of the last call on each file: with two processes, calls of different prompts can alternate */
	const writer = new Map<string, string | null>();
	const found = new Map<string, number>();
	events.forEach((e, i) => {
		if (e.t !== "before") return;
		const names = [e.path, ...(e.ino ? [e.ino] : [])];
		const keys = names.map((k) => `${k}\0${lo[i]}`);
		const blocked = lo[i] !== hi[i] || names.some((k) => lo[i] <= (murky.get(k) ?? -1));
		const viaPrompt = !blocked && lo[i] >= 0 && !keys.some((k) => reached.has(k));
		const taken = names.some((k) => writer.has(k) && writer.get(k) !== e.entry);
		for (const k of names) writer.set(k, e.entry);
		for (const k of keys) reached.add(k);
		if (lo[i] !== hi[i]) for (const k of names) murky.set(k, hi[i]);
		if (viaPrompt || e.batch || e.state.k !== "file" || !(blocked || taken || outside.has(i))) return;
		if (same(disk.file(e.path).state, e.state) || !disk.has(e.dir as string, e.state.h)) return;
		const key = `${e.path}\0${e.state.h}`;
		found.delete(key);
		found.set(key, i);
	});
	return [...found.values()].reverse();
}

// ---------------------------------------------------------------------------------------------
// Restoring
// ---------------------------------------------------------------------------------------------

function writeAll(fd: number, data: Buffer, position: number) {
	for (let done = 0; done < data.length; ) done += writeSync(fd, data, done, data.length - done, position + done);
}

const cannotCreate = (error: unknown) => ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Overwrite a file without replacing it. Nothing of the original is touched until the new content is known to fit. */
function writeInPlace(path: string, data: Buffer, expected: string) {
	const probe = join(dirname(path), `.rewind-${randomBytes(6).toString("hex")}.tmp`);
	try {
		const fd = openSync(probe, "wx", 0o600);
		try {
			writeAll(fd, data, 0);
			fsyncSync(fd); // some file systems only allocate now
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		if (!cannotCreate(error)) throw error; // no permission to try here; extending first still proves most of it
	} finally {
		rmSync(probe, { force: true });
	}
	const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
	try {
		const old = readFileSync(fd);
		if (sha(old) !== expected) throw new Error("changed while you were deciding");
		try {
			writeAll(fd, data.subarray(old.length), old.length); // the part that needs new space
			writeAll(fd, data.subarray(0, old.length), 0);
			ftruncateSync(fd, data.length);
			fsyncSync(fd);
		} catch (error) {
			try {
				writeAll(fd, old, 0);
				ftruncateSync(fd, old.length);
			} catch {}
			throw error;
		}
	} finally {
		closeSync(fd);
	}
}

/**
 * Atomic replace (temp file + rename) that keeps the current mode and group: edit/write never change them,
 * so differing ones are the user's. Files a rename would detach or alter (hard links, another owner, a group
 * we cannot give) are written in place.
 */
function writeRestored(item: PlanItem, data: Buffer, now: State) {
	const { path, target } = item;
	const st = now.k === "file" ? lstatSync(path) : undefined;
	const inPlace = () => writeInPlace(path, data, (now as { h: string }).h);
	if (st && (st.nlink > 1 || (process.getuid && st.uid !== process.getuid()))) return inPlace();
	const tmp = join(dirname(path), `.rewind-${randomBytes(6).toString("hex")}.tmp`);
	try {
		try {
			writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
		} catch (error) {
			if (st && cannotCreate(error)) return inPlace();
			throw error;
		}
		let mode = st ? st.mode & 0o7777 : (target as { m: number }).m;
		const gid = st ? st.gid : item.gid;
		if (gid !== undefined && gid !== lstatSync(tmp).gid) {
			try {
				chownSync(tmp, -1, gid);
			} catch {
				if (st) return inPlace();
				mode &= ~0o2070; // these rights were meant for another group
			}
		}
		chmodSync(tmp, mode);
		if (!same(readState(path, Number.POSITIVE_INFINITY).state, now)) throw new Error("changed while you were deciding");
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

/** Create the missing parents of `path`; `modes` collects the recorded ones to set once everything is written. */
function makeParents(path: string, recorded: [string, number][], modes: Map<string, number>) {
	const missing: string[] = [];
	for (let d = dirname(path); !existsSync(d) && d !== dirname(d); d = dirname(d)) missing.unshift(d);
	const known = new Map(recorded);
	for (const d of missing) {
		const mode = known.get(d);
		mkdirSync(d, mode === undefined ? {} : { mode: 0o700 });
		if (mode !== undefined) modes.set(d, mode);
	}
}

export interface RestoreResult {
	batch: string;
	done: string[];
	failed: { path: string; why: string }[];
	/** the outcome could not be written to the log */
	unlogged?: string;
}

/** Apply a plan. Each file is re-checked, backed up, then replaced; the backup is logged so it can be undone. */
export function restore(
	dir: string,
	items: PlanItem[],
	entry: string | null,
	limits: Limits,
	extra: { last?: string | null; cwd?: string } = {},
): RestoreResult {
	const batch = `${Date.now()}-${randomBytes(3).toString("hex")}`;
	const result: RestoreResult = { batch, done: [], failed: [] };
	const modes = new Map<string, number>();
	items.forEach((item, i) => {
		const { path, target } = item;
		try {
			if (item.blocked) throw new Error(item.blocked);
			if (target.k === "other") throw new Error(target.why);
			if (realTarget(item.lex) !== path) throw new Error("path now leads somewhere else (symlink changed)");
			const now = readState(path, limits.maxFile).state;
			// already there, through a hard link restored just before
			if (same(now, target)) return void result.done.push(path);
			if (!same(now, item.current)) throw new Error("changed while you were deciding");
			let data: Buffer | undefined;
			if (target.k === "file") {
				data = readFileSync(blobPath(item.blobDir, target.h));
				if (sha(data) !== target.h) throw new Error("snapshot is corrupted");
			}
			const id = `restore-${batch}-${i}`;
			let before: Before;
			try {
				// backups may exceed the session cap: a restore must never be impossible to undo
				before = snapshot(
					dir,
					{ id, path, cwd: dirname(path), entry, last: extra.last, batch, root: extra.cwd },
					{ ...limits, maxTotal: Number.POSITIVE_INFINITY },
				);
			} catch (error) {
				throw new Error(`left alone, because its current content could not be backed up: ${errorText(error)}`);
			}
			let error: unknown;
			try {
				if (!same(before.state, now)) throw new Error("changed while you were deciding");
				if (target.k === "absent") {
					unlinkSync(path);
					for (const d of item.newDirs) {
						try {
							rmdirSync(d); // only succeeds when empty
						} catch {
							break;
						}
					}
				} else {
					makeParents(path, item.dirs, modes);
					writeRestored(item, data as Buffer, now);
				}
			} catch (e) {
				error = e;
			}
			result.unlogged = recordAfter(dir, id, path, limits) ?? result.unlogged;
			// what is on disk decides what is reported
			const end = readState(path, limits.maxFile).state;
			if (same(end, target)) result.done.push(path);
			else if (!error) throw new Error("changed again right after it was restored");
			else if (same(end, now)) throw error;
			else {
				const copy = now.k === "file" ? `; its previous content is in ${blobPath(dir, now.h)}` : "";
				throw new Error(`${errorText(error)}, and the file is damaged${copy}`);
			}
		} catch (error) {
			result.failed.push({ path, why: (error as Error).message });
		}
	});
	for (const [d, mode] of modes) {
		try {
			chmodSync(d, mode);
		} catch {}
	}
	return result;
}

// ---------------------------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------------------------

/** The directory holds exactly what we write there and nothing else. */
function isOurs(dir: string): boolean {
	if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, "blobs")).isDirectory()) return false;
	const marked = !!readMarker(dir);
	for (const name of readdirSync(dir)) {
		if (name === "blobs") continue;
		if (name !== "log.jsonl" && !/^(oppi-rewind\.json(\.\d+\.tmp)?|pid-\d+)$/.test(name)) return false;
		if (!lstatSync(join(dir, name)).isFile() || (name === MARKER && !marked)) return false;
	}
	if (!readdirSync(join(dir, "blobs")).every((f) => /^[0-9a-f]{64}(\.\d+\.tmp)?$/.test(f) && lstatSync(blobPath(dir, f)).isFile())) return false;
	const { events, foreign } = parseLog(dir);
	return !foreign && (marked || events.length > 0); // directories of older versions have no marker, but a log
}

/**
 * Remove sessions untouched for 30 days: the first start that finds one marks it, a start at least a week
 * later removes it. `keep` names sessions in use; one that another remaining session was forked from stays too.
 */
export function prune(root: string, keep: string | Iterable<string>, now = Date.now()) {
	const kept = new Set(typeof keep === "string" ? [keep] : keep);
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return;
	}
	let parents: Set<string | undefined> | undefined;
	for (const name of names) {
		if (kept.has(name)) continue;
		const dir = join(root, name);
		try {
			const st = lstatSync(join(dir, "log.jsonl"));
			if (!st.isFile() || now - st.mtimeMs <= PRUNE_AFTER_MS) continue;
			parents ??= new Set(names.map((n) => readMarker(join(root, n))?.parent));
			if (parents.has(name) || !isOurs(dir) || otherProcesses(dir).length) continue;
			const log = `${st.size} ${st.mtimeMs}`;
			const marker = readMarker(dir);
			if (!marker?.expired || marker.log !== log || marker.expired > now) {
				writeMarker(dir, { expired: now, log });
				continue;
			}
			if (now - marker.expired < PRUNE_GRACE_MS) continue;
			for (const f of readdirSync(join(dir, "blobs"))) unlinkSync(blobPath(dir, f));
			rmdirSync(join(dir, "blobs"));
			for (const f of readdirSync(dir).filter((f) => f !== MARKER)) unlinkSync(join(dir, f));
			unlinkSync(join(dir, MARKER));
			rmdirSync(dir);
		} catch {}
	}
}

// ---------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------

const safeId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_");
const sessionDir = (ctx: ExtensionContext) => join(storeRoot(), safeId(ctx.sessionManager.getSessionId()));

function readHeader(file: string): { id?: string; parentSession?: string } {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		return JSON.parse(buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0)).split("\n")[0]);
	} finally {
		closeSync(fd);
	}
}

/** The sessions this one was forked from, nearest first. `upto` is the length of its log at the fork, when known. */
function ancestors(ctx: ExtensionContext): { id: string; dir: string; upto?: number }[] {
	const out: { id: string; dir: string; upto?: number }[] = [];
	let marker = readMarker(sessionDir(ctx));
	let file = ctx.sessionManager.getHeader()?.parentSession;
	while (out.length < 10) {
		let header: { id?: string; parentSession?: string } | undefined;
		try {
			if (file) header = readHeader(file);
		} catch {}
		const id = marker?.parent ?? (header?.id && safeId(header.id));
		if (!id || id !== safeId(id)) break;
		const dir = join(storeRoot(), id);
		out.push({ id, dir, upto: marker?.upto });
		marker = readMarker(dir);
		file = header?.parentSession;
	}
	return out;
}

/** Write down that this session is a fork, and where in its parent's log, so later work there is not taken for ours. */
function noteFork(ctx: ExtensionContext, reason: string | undefined) {
	const [parent, ...older] = ancestors(ctx);
	const dir = sessionDir(ctx);
	if (!parent || readMarker(dir)?.parent) return;
	const justForked = reason === "fork" || (reason === "startup" && process.argv.some((a) => a === "--fork" || a.startsWith("--fork=")));
	// a parent without a log may still get one: only a new fork can say that none of it is shared
	if (!justForked && ![parent, ...older].some((a) => existsSync(a.dir))) return;
	let size = 0;
	try {
		size = statSync(join(parent.dir, "log.jsonl")).size;
	} catch {}
	ensureDir(dir);
	closeSync(openSync(join(dir, "log.jsonl"), "a", 0o600));
	writeMarker(dir, { parent: parent.id, ...(justForked ? { upto: size } : {}) });
}

const isPrompt = (e: { type: string; message?: any }) => e.type === "message" && e.message.role === "user";

/** This session's events in log order, after those it shares with the sessions it was forked from, and its prompts in order. */
function sessionEvents(ctx: ExtensionContext): { events: LogEvent[]; order: Map<string, number> } {
	const order = new Map<string, number>();
	for (const e of ctx.sessionManager.getEntries()) if (isPrompt(e)) order.set(e.id, order.size);
	const events = loadEvents(sessionDir(ctx));
	for (const { dir, upto } of ancestors(ctx)) {
		const kept = new Set<string>();
		const inherited: LogEvent[] = [];
		for (const e of loadEvents(dir, upto)) {
			if (e.t === "after") {
				if (kept.has(e.id)) inherited.push(e);
				continue;
			}
			// a restore belongs to us only if it is known to have happened before the fork
			const ours = e.batch ? upto !== undefined && !!e.last && order.has(e.last) : !!e.entry && order.has(e.entry);
			if (!ours) continue;
			kept.add(e.id);
			inherited.push(e.last && order.has(e.last) ? e : { ...e, last: e.entry });
		}
		events.unshift(...inherited);
	}
	return { events, order };
}

interface Prompt {
	id: string;
	index: number;
	text: string;
	onBranch: boolean;
}

const promptText = (content: any): string =>
	typeof content === "string" ? content : content.map((c: any) => (c.type === "text" ? c.text : "")).join(" ");

/** Newest first. */
function prompts(ctx: ExtensionContext, events: LogEvent[], order: Map<string, number>): Prompt[] {
	const branch = new Set(ctx.sessionManager.getBranch().map((e) => e.id));
	const withChanges = new Set(events.flatMap((e) => (e.t === "before" ? [e.entry, e.last] : [])));
	const out: Prompt[] = [];
	for (const e of ctx.sessionManager.getEntries()) {
		if (!isPrompt(e) || (!branch.has(e.id) && !withChanges.has(e.id))) continue;
		out.push({ id: e.id, index: order.get(e.id) as number, text: asTyped(promptText((e as any).message.content)), onBranch: branch.has(e.id) });
	}
	return out.reverse();
}

// ---------------------------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------------------------

/** Printable single line: file names and prompts must not inject terminal control sequences. */
const clean = (s: string, max = 200) => {
	const line = s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/ +/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const shown = (path: string, cwd: string) => {
	const root = realTarget(cwd);
	return clean(inside(path, root) ? relative(root, path) : path);
};

const count = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

/** Pi's selector does not scroll, so lists are sized to the terminal. */
const fit = (reserved: number, max: number) => Math.max(3, Math.min(max, (process.stdout.rows || 30) - reserved));

function describe(items: PlanItem[], cwd: string): string {
	const limit = fit(20, 12);
	const lines = items.slice(0, limit).map((i) => {
		const verb = i.blocked ? "skip   " : i.target.k === "absent" ? "delete " : i.current.k === "absent" ? "create " : "revert ";
		const warning = i.external ? "  ⚠ changed outside edit/write" : i.later ? "  ⚠ changed again since" : "";
		return `  ${verb} ${shown(i.path, cwd)}${i.blocked ? ` (${i.blocked})` : warning}`;
	});
	const hidden = items.slice(limit);
	if (hidden.length) {
		const flagged = hidden.filter((i) => i.external || i.later || i.blocked).length;
		lines.push(`  … and ${hidden.length} more${flagged ? ` (${flagged} of them changed since or skipped)` : ""}`);
	}
	return lines.join("\n");
}

/** Show the changes and ask. Returns the items to restore, or undefined when the user cancels. */
async function confirm(ctx: ExtensionContext, heading: string, items: PlanItem[]): Promise<PlanItem[] | undefined> {
	const usable = items.filter((i) => !i.blocked);
	const external = usable.filter((i) => i.external);
	const later = usable.filter((i) => i.later && !i.external);
	const untouched = usable.filter((i) => !i.external && !i.later);
	const flagged = external.length + later.length;
	let title = `${heading}\n\n${describe(items, ctx.cwd)}\n\n${BASH_NOTE}\nThe current files are backed up first.`;
	if (external.length) {
		title += `\n\n⚠ ${count(external.length)} changed by something other than the agent's edit/write (you, bash, another program). Restoring overwrites those changes.`;
	}
	if (later.length) title += `\n\n⚠ ${count(later.length)} changed again after that. Restoring overwrites the newer version.`;
	const all = external.length
		? `Restore ${count(usable.length)}, overwriting outside changes`
		: `Restore ${count(usable.length)}${later.length ? ", overwriting newer changes" : ""}`;
	const some = flagged && untouched.length ? `Restore only the ${count(untouched.length)} not changed ${external.length ? "outside" : "since"}` : undefined;
	const options = flagged ? ["Cancel", ...(some ? [some] : []), all] : [all, "Cancel"];
	if (usable.length === 0) return void (await ctx.ui.select(`${title}\n\nNothing can be restored.`, ["Cancel"]));
	const choice = await ctx.ui.select(title, options);
	if (choice === all) return usable;
	if (some && choice === some) return untouched;
	return undefined;
}

function report(ctx: ExtensionContext, result: RestoreResult, chosen: PlanItem[], items: PlanItem[]) {
	const lines = [`Restored ${count(result.done.length)}.`];
	const blocked = items.filter((i) => i.blocked && !chosen.includes(i));
	const left = items.length - chosen.length - blocked.length;
	if (left) lines.push(`Left ${count(left)} untouched.`);
	const problems = [...result.failed, ...blocked.map((i) => ({ path: i.path, why: i.blocked }))];
	for (const f of problems.slice(0, 10)) lines.push(`Not restored: ${shown(f.path, ctx.cwd)} (${clean(f.why as string, 300)})`);
	if (problems.length > 10) lines.push(`… and ${problems.length - 10} more not restored.`);
	if (result.unlogged) lines.push(`The rewind log could not be updated (${result.unlogged}); after a restart these files will show as changed outside.`);
	if (result.done.length) lines.push("/rewind can undo this.");
	ctx.ui.notify(lines.join("\n"), problems.length || result.unlogged ? "warning" : "info");
}

/** Pick one of `length` entries, a page at a time, or one of the `extra` options above them (as a negative number). */
async function pick(ctx: ExtensionContext, title: string, extra: string[], length: number, label: (i: number) => string, what: string) {
	const size = fit(12 + extra.length, 15);
	const OLDER = `… older ${what}`;
	const NEWER = `… newer ${what}`;
	for (let from = 0; ; ) {
		const page = Array.from({ length: Math.min(size, length - from) }, (_, i) => label(from + i));
		const top = from ? [NEWER] : extra;
		const picked = await ctx.ui.select(title, [...top, ...page, ...(from + size < length ? [OLDER] : [])]);
		if (picked === undefined) return undefined;
		if (page.includes(picked)) return from + page.indexOf(picked);
		if (picked === OLDER) from += size;
		else if (from) from -= size;
		else return extra.includes(picked) ? extra.indexOf(picked) - extra.length : undefined;
	}
}

async function openPicker(ctx: ExtensionContext & Partial<Pick<ExtensionCommandContext, "navigateTree">>) {
	if (!ctx.isIdle()) return ctx.ui.notify("Wait for the agent to finish (or press Esc) before /rewind.", "warning");
	const limits = defaultLimits();
	const dir = sessionDir(ctx);
	const { events, order } = sessionEvents(ctx);
	const list = prompts(ctx, events, order);
	const disk = new Disk(limits);
	const { lo, hi } = positions(events, order);
	const names = new Map(list.map((p) => [p.id, clean(p.text, 40) || "(no text)"]));

	const undos = undoable(events, limits, disk);
	const lost = overwritten(events, order, disk);
	const what = (u: Version) => (u.entry === null ? "undo" : "code restore");
	const extra: string[] = [];
	if (undos.length) extra.push(`↶ Undo the last ${what(undos[0])} (${count(undos[0].items.length)})`);
	const more = undos.length - 1 + lost.length;
	if (undos.length > 1 || lost.length) extra.push(`↶ Earlier versions: older restores, overwritten edits (${more})`);
	if (!list.length && !extra.length) return ctx.ui.notify("Nothing to rewind yet.", "info");

	const since = (p: Prompt, d: Disk) => plan(events, (_e, i) => (lo[i] >= p.index ? true : hi[i] >= p.index ? "unsure" : false), limits, d);
	const others = otherProcesses(dir);
	const note = others.length ? `${BASH_NOTE}\n⚠ This session is also open in another oppi (process ${others.join(", ")}).` : BASH_NOTE;
	const picked = await pick(ctx, `Rewind to before which prompt?\n${note}`, extra, list.length, (i) => {
		const n = since(list[i], disk).length;
		return `${list.length - i}. ${clean(list[i].text, 60) || "(no text)"}  [${n ? count(n) : "no file changes"}]${list[i].onBranch ? "" : " (rewound)"}`;
	}, "prompts");
	if (picked === undefined) return;
	const last = [...order.keys()].at(-1) ?? null;
	const apply = (entry: string | null, chosen: PlanItem[]) => {
		if (!ctx.isIdle()) throw new Error("the agent has started working; nothing was changed");
		return restore(dir, chosen, entry, limits, { last, cwd: ctx.cwd });
	};

	if (picked < 0) {
		let version = undos[0];
		let heading = `Undo the last ${undos.length ? what(version) : ""}:`;
		if (picked === -1 && (undos.length > 1 || lost.length)) {
			const versions: { label: string; when: string; get: () => Version }[] = [
				...undos.slice(1).map((u) => {
					const when = `before ${u.entry === null ? "an undo" : `rewinding to “${names.get(u.entry) ?? "?"}”`}`;
					return { when, label: `${when}: ${u.items.map((i) => shown(i.path, ctx.cwd)).join(", ")}`, get: () => u };
				}),
				...lost.map((index) => {
					const e = events[index] as Before;
					return {
						when: "before the agent overwrote them",
						label: `${shown(e.path, ctx.cwd)}, changed in between and overwritten during “${names.get(e.entry ?? "") ?? "?"}”`,
						get: () => ({ entry: null, items: plan(events, (_e, i) => i === index, limits, disk, true) }),
					};
				}),
			];
			const chosen = await pick(ctx, `Bring back which version?\n${note}`, [], versions.length, (i) => `${i + 1}. ${clean(versions[i].label, 110)}`, "versions");
			if (chosen === undefined) return;
			version = versions[chosen].get();
			heading = `Bring back the files as they were ${versions[chosen].when}:`;
		}
		const chosen = await confirm(ctx, heading, version.items);
		if (chosen) report(ctx, apply(null, chosen), chosen, version.items);
		return;
	}

	const prompt = list[picked];
	const items = since(prompt, disk);
	const CODE = "Restore code only";
	const CHAT = "Restore conversation only";
	const BOTH = "Restore code and conversation";
	const canChat = !!ctx.navigateTree;
	const choice = await ctx.ui.select(
		`Before: "${clean(prompt.text, 60)}"\n${items.length ? `${count(items.length)} can be rolled back.` : "No tracked file changes since this prompt."}\n${canChat ? note : `${note}\nType /rewind to restore the conversation too.`}`,
		[...(canChat && items.length ? [BOTH] : []), ...(canChat ? [CHAT] : []), ...(items.length ? [CODE] : []), "Cancel"],
	);
	if (choice !== BOTH && choice !== CHAT && choice !== CODE) return;

	let done: (() => void) | undefined;
	if (choice !== CHAT) {
		// planned again: files may have changed while the menu was open
		const fresh = since(prompt, new Disk(limits));
		if (fresh.length) {
			const chosen = await confirm(ctx, "These files will change:", fresh);
			if (!chosen) return;
			const result = apply(prompt.id, chosen);
			done = () => report(ctx, result, chosen, fresh);
		}
	}
	try {
		if (choice !== CODE && ctx.navigateTree) {
			// Pi moves the session to just before the prompt and puts its text back in the editor.
			const { cancelled } = await ctx.navigateTree(prompt.id);
			if (cancelled) ctx.ui.notify("Conversation was not rewound.", "warning");
		}
	} finally {
		done?.(); // after navigateTree, which redraws the chat and would drop the message
	}
}

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

export default function rewind(pi: ExtensionAPI) {
	/** Pi's tool call id -> the logged snapshot that still needs its result state. */
	const pending = new Map<string, { id: string; dir: string; path: string }>();
	let registered = false;
	let open = false;
	let stopListening: (() => void) | undefined;

	const settle = (callId: string) => {
		const call = pending.get(callId);
		if (!call) return;
		pending.delete(callId);
		recordAfter(call.dir, call.id, call.path, defaultLimits());
	};

	const show = async (ctx: Parameters<typeof openPicker>[0]) => {
		if (ctx.mode !== "tui" || open) return;
		open = true;
		try {
			await openPicker(ctx);
		} catch (error) {
			ctx.ui.notify(`/rewind failed: ${(error as Error).message}`, "error");
		} finally {
			open = false;
		}
	};

	const onOpenRequest = async (data: unknown) => {
		const ctx = (data as { ctx?: ExtensionContext } | undefined)?.ctx;
		if (!ctx || ctx.mode !== "tui" || open || !ctx.isIdle()) return;
		// Only a command may rewind the conversation, so run ours. If its name is taken, Pi would send the
		// text to the model instead: then open the picker here, which offers the code only.
		if (pi.getCommands?.().some((c) => c.name === "rewind" && c.source === "extension")) {
			pi.sendUserMessage("/rewind", { expandPromptTemplates: true });
		} else await show(ctx);
	};

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		try {
			const dir = sessionDir(ctx);
			const set = process.env.OPPI_REWIND_DIR;
			if (set && !isAbsolute(set) && !/^~(\/|$)/.test(set) && existsSync(join(resolve(ctx.cwd, set), basename(dir), "log.jsonl"))) {
				ctx.ui.notify(
					`OPPI_REWIND_DIR is relative and now means ${storeRoot()}. Snapshots an older oppi took in this session are in ${resolve(ctx.cwd, set)}; set an absolute path to use them.`,
					"warning",
				);
			}
			noteFork(ctx, event?.reason);
			if (existsSync(join(dir, "log.jsonl"))) {
				ensureDir(dir);
				utimesSync(join(dir, "log.jsonl"), new Date(), new Date()); // in use, so not due for removal
			}
			const others = otherProcesses(dir);
			// single.ts, where it is loaded, asks about this itself
			if (others.length && !(globalThis as any)[Symbol.for("oppi.single")]) {
				ctx.ui.notify(`This session is also open in another oppi (process ${others.join(", ")}). /rewind skips files the other one changed.`, "warning");
			}
			prune(storeRoot(), [basename(dir), ...ancestors(ctx).map((a) => a.id)]);
		} catch {}
		stopListening ??= pi.events?.on("oppi:open-rewind", onOpenRequest);
		if (registered) return;
		registered = true;
		pi.registerCommand("rewind", {
			description: "Restore files and/or conversation to before an earlier prompt",
			handler: async (_args, commandCtx) => show(commandCtx),
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		for (const callId of [...pending.keys()]) settle(callId);
		stopListening?.();
		stopListening = undefined;
		if (ctx.mode !== "tui") return;
		try {
			const dir = sessionDir(ctx);
			appendEvent(dir, undefined, true); // last chance for anything a full disk held back
			rmSync(join(dir, `pid-${process.pid}`), { force: true });
		} catch {}
	});

	// Must not throw: Pi blocks the tool call when a tool_call handler fails.
	pi.on("tool_call", (event, ctx) => {
		if (ctx.mode !== "tui" || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const path = (event.input as { path?: unknown }).path;
		if (typeof path !== "string") return;
		try {
			const entry = ctx.sessionManager.getBranch().findLast(isPrompt)?.id ?? null;
			const last = ctx.sessionManager.getEntries().findLast(isPrompt)?.id ?? null;
			const dir = sessionDir(ctx);
			// unique across resumes: some providers repeat tool call ids
			const id = `${event.toolCallId}-${randomBytes(4).toString("hex")}`;
			const taken = snapshot(dir, { id, path, cwd: ctx.cwd, entry, last }, defaultLimits());
			pending.set(event.toolCallId, { id, dir, path: taken.path });
			if (taken.state.k === "other") {
				ctx.ui.notify(`/rewind cannot restore ${clean(path)}: ${taken.state.why}`, "warning");
			} else if (taken.unlogged) {
				ctx.ui.notify(`/rewind may forget this change to ${clean(path)} when oppi exits: its log could not be written (${taken.unlogged})`, "warning");
			}
		} catch (error) {
			ctx.ui.notify(`/rewind could not snapshot ${clean(path)}: ${(error as Error).message}`, "warning");
		}
	});

	pi.on("tool_result", (event) => settle(event.toolCallId));
	pi.on("tool_execution_end", (event) => settle(event.toolCallId)); // blocked calls have no tool_result
	pi.on("agent_end", () => {
		for (const callId of [...pending.keys()]) settle(callId);
	});
}
