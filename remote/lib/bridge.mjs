// Finds the sessions that publish themselves (extension/remote.ts) and talks to their unix sockets.
import { EventEmitter } from "node:events";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { dirProblem, readPrivateJson, uid } from "./files.mjs";
import { cleanText } from "./state.mjs";

export const SID = /^[0-9a-f]{32}$/;
const STATES = new Set(["idle", "working", "waiting", "error"]);
const MAX_SESSIONS = 200;

/** Where sessions may publish. All are looked at: a hub run by systemd and a login shell can disagree on XDG_RUNTIME_DIR. */
export function bridgeDirs(env = process.env) {
	const dirs = [`/run/user/${uid}/oppi`, `/tmp/oppi-${uid}`];
	if (env.XDG_RUNTIME_DIR?.startsWith("/")) dirs.unshift(join(env.XDG_RUNTIME_DIR, "oppi"));
	return [...new Set(dirs)];
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false; // also EPERM: not our process, so not our session
	}
};
const number = (v) => (Number.isFinite(v) ? v : undefined);
/** Paths are kept exactly or dropped: a cleaned path would name another file. */
const path = (v) => (typeof v === "string" && v.startsWith("/") && v.length <= 4096 && !/\p{Cc}/u.test(v) ? v : undefined);

/** Only known fields, with known types. */
function cleanInfo(raw, sid) {
	if (raw?.v !== 1 || raw.sid !== sid || !Number.isInteger(raw.pid) || raw.pid < 2) return undefined;
	const text = (v, max) => cleanText(v, max) || undefined;
	return {
		v: 1, sid, pid: raw.pid,
		sessionId: text(raw.sessionId, 100),
		cwd: path(raw.cwd),
		name: text(raw.name, 200),
		title: text(raw.title, 200),
		model: typeof raw.model === "object" && raw.model ? { provider: text(raw.model.provider, 100), id: text(raw.model.id, 200), name: text(raw.model.name, 200) } : text(raw.model, 200),
		mode: text(raw.mode, 40),
		thinking: text(raw.thinking, 40),
		state: STATES.has(raw.state) ? raw.state : "idle",
		tool: text(raw.tool, 200),
		contextPercent: number(raw.contextPercent),
		startedAt: number(raw.startedAt) ?? text(raw.startedAt, 40),
		updatedAt: number(raw.updatedAt) ?? text(raw.updatedAt, 40),
	};
}

/** {sessions: Map sid -> {info, socket}, problems: string[]} */
export function scanSessions(dirs) {
	const sessions = new Map();
	const problems = [];
	for (const dir of dirs) {
		const problem = dirProblem(dir);
		if (problem) {
			if (problem !== "missing") problems.push(problem);
			continue;
		}
		for (const file of readdirSync(dir)) {
			const sid = file.endsWith(".json") ? file.slice(0, -5) : "";
			if (!SID.test(sid) || sessions.has(sid) || sessions.size >= MAX_SESSIONS) continue;
			try {
				const info = cleanInfo(readPrivateJson(join(dir, file), { max: 64 << 10 }), sid);
				const socket = join(dir, `${sid}.sock`);
				if (info && alive(info.pid) && socketOk(socket)) sessions.set(sid, { info, socket });
			} catch {} // half-removed or not trustworthy: not listed
		}
	}
	return { sessions, problems };
}

function socketOk(file) {
	const st = lstatSync(file);
	return st.isSocket() && st.uid === uid && !(st.mode & 0o077);
}

/** pid is ancestor or one of its descendants (Linux). */
export function descendsFrom(pid, ancestor) {
	for (let i = 0; i < 12 && pid > 1; i++) {
		if (pid === ancestor) return true;
		try {
			pid = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
		} catch {
			return false;
		}
	}
	return false;
}

/**
 * One connection to a session. Emits "frame" for every message after a valid hello, which arrives as the first frame,
 * and "close" exactly once. `wantEvents` false skips parsing of the event stream.
 */
export class BridgeConnection extends EventEmitter {
	ready = false;
	closed = false;
	#parts = [];
	#size = 0;

	constructor({ socket, sid, wantEvents = true, maxFrame = 8 << 20, helloMs = 5000 }) {
		super();
		this.sid = sid;
		this.wantEvents = wantEvents;
		this.maxFrame = maxFrame;
		this.sock = connect({ path: socket });
		this.timer = setTimeout(() => this.close(), helloMs);
		this.sock.on("data", (chunk) => this.#data(chunk));
		this.sock.on("error", () => this.close());
		this.sock.on("end", () => this.close());
		this.sock.on("close", () => this.close());
	}

	#data(chunk) {
		let from = 0;
		for (let nl; !this.closed && (nl = chunk.indexOf(10, from)) >= 0; from = nl + 1) {
			this.#parts.push(chunk.subarray(from, nl));
			const line = this.#parts.length === 1 ? this.#parts[0] : Buffer.concat(this.#parts);
			this.#parts = [];
			this.#size = 0;
			if (line.length > this.maxFrame) return this.close();
			this.#line(line.toString("utf8"));
		}
		if (this.closed || from >= chunk.length) return;
		this.#parts.push(chunk.subarray(from));
		this.#size += chunk.length - from;
		if (this.#size > this.maxFrame) this.close();
	}

	#line(line) {
		if (!line.trim()) return;
		if (this.ready && !this.wantEvents && line.startsWith('{"t":"ev"')) return;
		let frame;
		try {
			frame = JSON.parse(line);
		} catch {
			return this.close();
		}
		if (!frame || typeof frame !== "object" || typeof frame.t !== "string") return this.close();
		if (!this.ready) {
			// Whoever answers must be the session that was asked for.
			if (frame.t !== "hello" || frame.v !== 1 || (frame.info?.sid ?? frame.sid) !== this.sid) return this.close();
			this.ready = true;
			clearTimeout(this.timer);
		}
		this.emit("frame", frame);
	}

	send(message) {
		if (this.closed) return;
		this.sock.write(`${JSON.stringify(message)}\n`);
		if (this.sock.writableLength > 4 << 20) this.close(); // it stopped reading
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		this.sock.destroy();
		this.emit("close");
	}
}

/** One shared connection per session for requests, closed after a quiet minute. */
export class BridgeCalls {
	#open = new Map();
	constructor({ timeoutMs = 30_000, idleMs = 60_000 } = {}) {
		this.timeoutMs = timeoutMs;
		this.idleMs = idleMs;
	}

	/** Resolves to the session's {ok, error, data}, or rejects with .code "gone" or "timeout". */
	call(session, message) {
		const entry = this.#entry(session);
		const same = entry.pending.get(message.rid);
		if (same) return same.promise; // a retry while the first is still being answered
		const waiting = Promise.withResolvers();
		const fail = (code, text) => {
			clearTimeout(waiting.timer);
			entry.pending.delete(message.rid);
			this.#rest(session.info.sid, entry);
			waiting.reject(Object.assign(new Error(text), { code }));
		};
		waiting.fail = fail;
		waiting.timer = setTimeout(() => fail("timeout", "the session did not answer in time"), this.timeoutMs);
		entry.pending.set(message.rid, waiting);
		clearTimeout(entry.idle);
		if (entry.conn.ready) entry.conn.send(message);
		else entry.conn.once("ready", () => entry.conn.send(message));
		return waiting.promise;
	}

	#entry(session) {
		const { sid } = session.info;
		let entry = this.#open.get(sid);
		if (entry) return entry;
		const conn = new BridgeConnection({ socket: session.socket, sid, wantEvents: false });
		entry = { conn, pending: new Map() };
		this.#open.set(sid, entry);
		conn.on("frame", (frame) => {
			if (frame.t === "hello") return conn.emit("ready");
			const waiting = frame.t === "res" && entry.pending.get(frame.rid);
			if (!waiting) return;
			clearTimeout(waiting.timer);
			entry.pending.delete(frame.rid);
			this.#rest(sid, entry);
			waiting.resolve(frame);
		});
		conn.on("close", () => {
			clearTimeout(entry.idle);
			if (this.#open.get(sid) === entry) this.#open.delete(sid);
			for (const waiting of [...entry.pending.values()]) waiting.fail("gone", "the session closed or did not respond");
		});
		return entry;
	}

	#rest(sid, entry) {
		if (entry.pending.size || entry.conn.closed) return;
		clearTimeout(entry.idle);
		entry.idle = setTimeout(() => entry.conn.close(), this.idleMs);
		entry.idle.unref();
	}

	close() {
		for (const { conn } of [...this.#open.values()]) conn.close();
	}
}
