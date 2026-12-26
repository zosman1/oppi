// The web server behind `oppi remote`. It listens on 127.0.0.1 only and is reached over `tailscale serve` or `ssh -L`.
// A device token is as powerful as a shell, so every request goes through: exact Host, exact route, exact Origin,
// token, limits, field-by-field validation. Request handling keeps no other state than open streams.
import { EventEmitter } from "node:events";
import { constants as C, existsSync, readFileSync, watch } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { BridgeCalls, BridgeConnection, bridgeDirs, descendsFrom, scanSessions } from "./lib/bridge.mjs";
import { agentDir, stateDir, unlinkQuiet, writePrivate } from "./lib/files.mjs";
import { HttpError, parseRpc, RID } from "./lib/ops.mjs";
import { listFolders, oppiCommand, processRunning, startInTmux } from "./lib/start.mjs";
import { addDevice, audit, cleanText, findDevice, machineName, readConfig, readDevices, redeemPairingCode, revokeDevices } from "./lib/state.mjs";
import { cleanUploads, isUpload, saveUpload, UPLOAD_MAX } from "./lib/uploads.mjs";

export const HOST = "127.0.0.1";
const LIMITS = {
	headersMs: 10_000, jsonBytes: 512 << 10, jsonMs: 15_000, pairBytes: 1024, uploadBytes: UPLOAD_MAX, uploadMs: 300_000, uploadIdleMs: 30_000,
	connections: 256, streams: 64, deviceStreams: 16, deviceCalls: 32, uploads: 4,
	pairPerMinute: 10, badTokenPerMinute: 60, requestsPerSecond: 20, startPerMinute: 6, uploadsPerMinute: 60,
	backlogBytes: 16 << 20, heartbeatMs: 15_000, startWaitMs: 25_000, rpcMs: 30_000,
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const STATIC = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/index.html": ["index.html", "text/html; charset=utf-8"],
	"/app.js": ["app.js", "text/javascript; charset=utf-8"],
	"/style.css": ["style.css", "text/css; charset=utf-8"],
	"/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
	"/icon.svg": ["icon.svg", "image/svg+xml"],
	"/apple-touch-icon.png": ["apple-touch-icon.png", "image/png"],
	"/icon-192.png": ["icon-192.png", "image/png"],
	"/icon-512.png": ["icon-512.png", "image/png"],
	"/icon-maskable.png": ["icon-maskable.png", "image/png"],
};
const ROUTES = {
	"/api/pair": ["POST", "pair"],
	"/api/logout": ["POST", "logout"],
	"/api/start": ["POST", "start"],
	"/api/me": ["GET", "me"],
	"/api/sessions": ["GET", "sessions"],
	"/api/events": ["GET", "events"],
	"/api/folders": ["GET", "folders"],
};
const SESSION_ROUTES = { stream: ["GET", "stream"], rpc: ["POST", "rpc"], upload: ["POST", "upload"] };

/** Token bucket: `burst` at once, refilled at `perSecond`. */
class Bucket {
	constructor(burst, perSecond) {
		Object.assign(this, { burst, perSecond, left: burst, at: performance.now() });
	}
	#refill() {
		const now = performance.now();
		this.left = Math.min(this.burst, this.left + ((now - this.at) / 1000) * this.perSecond);
		this.at = now;
	}
	get empty() {
		this.#refill();
		return this.left < 1;
	}
	take() {
		if (this.empty) return false;
		this.left--;
		return true;
	}
}
const perMinute = (n) => new Bucket(n, n / 60);

const headerCount = (req, name) => req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === name).length;

/** For the person who opens the address before the computer knows it. It does not repeat the name from the request. */
const UNKNOWN_HOST = `oppi remote is running, but not under this address.

On the computer, allow the name you see in the address bar of your browser:

  oppi remote allow-host NAME        for example: oppi remote allow-host my-pc.example.ts.net

Then run "oppi remote pair" there and scan the new code.
`;

export function createHub(options = {}) {
	const env = options.env ?? process.env;
	const agent = options.agentDir ?? agentDir(env);
	const state = stateDir(agent);
	const dirs = options.bridgeDirs ?? bridgeDirs(env);
	const web = options.webDir ?? join(dirname(fileURLToPath(import.meta.url)), "web");
	const command = options.command ?? oppiCommand();
	const limits = { ...LIMITS, ...options.limits };
	const log = options.log ?? ((text) => console.error(`oppi remote: ${text}`));
	const started = Date.now();

	const calls = new BridgeCalls({ timeoutMs: limits.rpcMs });
	const lastSeen = new Map();
	const perDevice = new Map(); // id -> {requests, starts, uploads: Bucket, open: Set of responses, streams: Set}
	const pairing = perMinute(limits.pairPerMinute);
	const badTokens = perMinute(limits.badTokenPerMinute);
	const changes = new EventEmitter().setMaxListeners(0);
	const recentStarts = new Map();
	let port;
	let uploading = 0;
	let lastProblem = "";

	const device = (id) => {
		let d = perDevice.get(id);
		if (!d) {
			d = {
				requests: new Bucket(limits.requestsPerSecond * 4, limits.requestsPerSecond),
				starts: perMinute(limits.startPerMinute), uploads: perMinute(limits.uploadsPerMinute),
				open: new Set(), streams: new Set(), calls: 0,
			};
			perDevice.set(id, d);
		}
		return d;
	};

	// --- devices: read again for every request, and watched to cut open streams ---

	const once = (text) => {
		if (text !== lastProblem) log(text);
		lastProblem = text;
	};
	/** Fails closed: a damaged or unsafe file means no device is accepted. */
	function devices() {
		try {
			return readDevices(state);
		} catch (e) {
			once(`${e.message}. No device is accepted until this is fixed.`);
			return [];
		}
	}
	function cutRevoked() {
		if (!perDevice.size) return;
		const valid = new Set(devices().map((d) => d.id));
		for (const [id, d] of perDevice) {
			if (valid.has(id)) continue;
			perDevice.delete(id);
			lastSeen.delete(id);
			for (const res of d.open) res.destroy();
		}
	}

	// --- sessions ---

	function scan() {
		const found = scanSessions(dirs);
		if (found.problems.length) once(found.problems.join("; "));
		return found;
	}
	function sessionList({ sessions, problems } = scan()) {
		return { sessions: [...sessions.values()].map((s) => s.info), ...(problems.length ? { warning: problems.join("; ") } : {}) };
	}
	const findSession = (sid) => scan().sessions.get(sid) ?? notFound("this session is not running");
	const notFound = (message) => {
		throw new HttpError(404, message);
	};

	// --- request plumbing ---

	function send(req, res, status, body, headers = {}) {
		if (res.headersSent || res.destroyed) return res.destroy();
		const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
		const unread = !req.complete && (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"]) > 0);
		res.writeHead(status, {
			"Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(data), ...headers,
			...(unread ? { Connection: "close" } : {}),
		});
		res.end(req.method === "HEAD" ? undefined : data);
		if (unread) {
			// Discard for a moment, so that the answer is not lost to a reset; then hang up.
			req.removeAllListeners("data");
			req.on("error", () => {}).resume();
			setTimeout(() => req.socket.destroy(), 1000).unref();
		}
	}

	/** Chunks of the body, ending in an error when it is too large or too slow. */
	async function* body(req, res, { max, ms, idleMs = ms }) {
		if (Number(req.headers["content-length"]) > max) throw new HttpError(413, "the request is too large");
		if (req.headers.expect !== undefined) res.writeContinue();
		let size = 0;
		let slow = false;
		const abort = () => {
			slow = true;
			req.emit("too-slow");
		};
		const total = setTimeout(abort, ms);
		let idle = setTimeout(abort, idleMs);
		const queue = [];
		let wake;
		let ended = false;
		let failed = false;
		const signal = () => wake?.();
		const onData = (chunk) => {
			queue.push(chunk);
			req.pause();
			clearTimeout(idle);
			idle = setTimeout(abort, idleMs);
			signal();
		};
		const onEnd = () => ((ended = true), signal());
		const onFail = () => ((failed = true), signal());
		req.on("data", onData).on("end", onEnd).on("error", onFail).on("close", onFail).on("too-slow", signal);
		try {
			for (;;) {
				while (queue.length) {
					const chunk = queue.shift();
					size += chunk.length;
					if (size > max) throw new HttpError(413, "the request is too large");
					yield chunk;
				}
				if (slow) throw new HttpError(408, "the request was too slow");
				if (ended) return;
				if (failed || req.destroyed) throw new HttpError(400, "the request was cut off");
				const next = new Promise((resolve) => (wake = resolve));
				req.resume();
				await next;
			}
		} finally {
			clearTimeout(total);
			clearTimeout(idle);
			req.off("data", onData).off("end", onEnd).off("close", onFail).off("too-slow", signal);
		}
	}

	async function json(req, res, max) {
		if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "send application/json");
		const chunks = [];
		for await (const chunk of body(req, res, { max, ms: limits.jsonMs })) chunks.push(chunk);
		let value;
		try {
			value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
		} catch {
			throw new HttpError(400, "the body is not valid JSON");
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "the body must be a JSON object");
		return value;
	}

	/** The origin a browser must be on for this Host, or undefined if the Host is not ours (DNS rebinding). */
	function originFor(host) {
		if ([`${HOST}:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return `http://${host}`;
		let hosts = [];
		try {
			hosts = readConfig(state).hosts;
		} catch (e) {
			once(e.message);
		}
		const name = host.replace(/:443$/, "");
		return hosts.includes(name) ? `https://${name}` : undefined;
	}

	function authenticate(req) {
		const m = headerCount(req, "authorization") === 1 && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization);
		const found = m && findDevice(devices(), m[1]);
		if (!found) {
			if (!badTokens.take()) throw new HttpError(429, "too many attempts; wait a minute");
			throw new HttpError(401, "this device is not paired");
		}
		lastSeen.set(found.id, Date.now());
		return { id: found.id, name: found.name, createdAt: found.createdAt, hash: found.hash };
	}

	async function handle(req, res) {
		res.on("error", () => {});
		for (const [k, v] of [
			["Content-Security-Policy", CSP], ["X-Content-Type-Options", "nosniff"], ["Referrer-Policy", "no-referrer"], ["X-Frame-Options", "DENY"],
			["Cross-Origin-Resource-Policy", "same-origin"], ["Cross-Origin-Opener-Policy", "same-origin"], ["Cache-Control", "no-store"],
		]) res.setHeader(k, v);
		try {
			await route(req, res);
		} catch (e) {
			if (!(e instanceof HttpError)) log(`${req.method} failed: ${e.stack ?? e}`);
			const status = e instanceof HttpError ? e.status : 500;
			const page = !req.url.startsWith("/api/") && status === 421;
			if (page) return send(req, res, status, UNKNOWN_HOST, { "Content-Type": "text/plain; charset=utf-8" });
			send(req, res, status, { ok: false, error: status === 500 && !(e instanceof HttpError) ? "something went wrong; see the hub's log" : e.message }, e.headers);
		}
	}

	async function route(req, res) {
		if (headerCount(req, "tailscale-funnel-request")) throw new HttpError(403, "oppi remote does not work over Tailscale Funnel; use tailscale serve");
		const origin = headerCount(req, "host") === 1 ? originFor(req.headers.host.toLowerCase()) : undefined;
		if (!origin) throw new HttpError(421, "unknown host name. On the computer: oppi remote allow-host NAME");
		const [, path, query = ""] = /^(\/[^?#]{0,200})(?:\?([^#]{0,200}))?$/.exec(req.url) ?? notFound("not found");

		if (!path.startsWith("/api/")) return serveFile(req, res, path);

		const m = /^\/api\/s\/([0-9a-f]{32})\/([a-z]+)$/.exec(path);
		const table = m ? SESSION_ROUTES : ROUTES;
		const key = m ? m[2] : path;
		const [method, name] = Object.hasOwn(table, key) ? table[key] : notFound("not found");
		if (req.method !== method) throw Object.assign(new HttpError(405, "method not allowed"), { headers: { Allow: method } });
		const origins = headerCount(req, "origin");
		if ((method === "POST" || origins) && (origins !== 1 || req.headers.origin !== origin)) throw new HttpError(403, "wrong origin");
		if ((req.headers["sec-fetch-site"] ?? "same-origin") !== "same-origin") throw new HttpError(403, "wrong origin");
		if (name === "pair") return pair(req, res);

		const who = authenticate(req);
		const d = device(who.id);
		if (!d.requests.take()) throw new HttpError(429, "too many requests");
		d.open.add(res); // whatever is in here is destroyed when the device is revoked
		res.on("close", () => d.open.delete(res));
		const recheck = () => {
			if (res.destroyed || !devices().some((x) => x.id === who.id && x.hash === who.hash)) throw new HttpError(401, "this device is not paired");
		};
		await handlers[name]({ req, res, who, d, recheck, sid: m?.[1], query });
	}

	async function serveFile(req, res, path) {
		if (!Object.hasOwn(STATIC, path)) notFound("not found");
		if (req.method !== "GET" && req.method !== "HEAD") throw Object.assign(new HttpError(405, "method not allowed"), { headers: { Allow: "GET, HEAD" } });
		const [file, type] = STATIC[path];
		let data;
		try {
			const f = await open(join(web, file), C.O_RDONLY | C.O_NOFOLLOW);
			try {
				data = await f.readFile();
			} finally {
				await f.close();
			}
		} catch {
			notFound("this file is missing from the installation");
		}
		send(req, res, 200, data, { "Content-Type": type, "Cache-Control": "no-cache" });
	}

	async function pair(req, res) {
		if (!pairing.take()) throw new HttpError(429, "too many attempts; wait a minute");
		const { code, name } = await json(req, res, limits.pairBytes);
		if (typeof code !== "string" || code.length > 64 || !redeemPairingCode(state, code)) {
			audit(state, { op: "pair-failed" });
			throw new HttpError(403, "this code is wrong, used or expired");
		}
		const { token, device: added } = addDevice(state, name);
		audit(state, { device: added.id, op: "pair" });
		log(`paired "${added.name}" (${added.id})`);
		send(req, res, 200, { token, device: added });
	}

	// --- streams ---

	/** Sends headers and returns write(object); a reader that falls too far behind is cut off, never waited for. */
	function openStream({ res, d }) {
		if ([...perDevice.values()].reduce((n, x) => n + x.streams.size, 0) >= limits.streams) throw new HttpError(429, "too many open streams");
		// A phone that changed networks leaves dead streams behind, so the oldest makes room.
		if (d.streams.size >= limits.deviceStreams) d.streams.values().next().value.destroy();
		d.streams.add(res);
		res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
		res.write(": oppi\n\n");
		let written = 0;
		let stalled = 0;
		const beat = setInterval(() => {
			const now = res.socket?.bytesWritten ?? 0;
			stalled = res.writableLength > 0 && now === written ? stalled + 1 : 0;
			written = now;
			if (stalled >= 3) res.destroy();
			else res.write(": ping\n\n");
		}, limits.heartbeatMs);
		res.on("close", () => {
			clearInterval(beat);
			d.streams.delete(res);
		});
		return (object) => {
			if (res.destroyed || res.writableEnded) return;
			res.write(`data: ${JSON.stringify(object)}\n\n`); // JSON has no raw line breaks, so an event cannot be forged
			if (res.writableLength > limits.backlogBytes) res.destroy();
		};
	}

	const handlers = {
		me({ req, res, who }) {
			const info = { id: who.id, name: who.name, createdAt: who.createdAt };
			send(req, res, 200, { ...info, device: info, host: machineName() });
		},

		logout({ req, res, who, d }) {
			revokeDevices(state, who.id);
			audit(state, { device: who.id, op: "logout" });
			d.open.delete(res); // this answer may still arrive
			send(req, res, 200, { ok: true });
			cutRevoked();
		},

		sessions({ req, res }) {
			send(req, res, 200, sessionList());
		},

		folders({ req, res }) {
			send(req, res, 200, { folders: listFolders(agent, scan().sessions, env) });
		},

		events({ res, d }) {
			const write = openStream({ res, d });
			let last;
			const update = () => {
				const list = sessionList();
				const text = JSON.stringify(list);
				if (text !== last) write({ t: "sessions", ...list });
				last = text;
			};
			changes.on("sessions", update);
			res.on("close", () => changes.off("sessions", update));
			update();
		},

		stream({ res, d, who, sid, query }) {
			const session = findSession(sid);
			let since;
			if (query) {
				const p = /^epoch=(\d{1,15})&seq=(\d{1,15})$/.exec(query);
				if (!p) throw new HttpError(400, "epoch and seq must be numbers");
				since = { epoch: Number(p[1]), seq: Number(p[2]) };
			}
			const write = openStream({ res, d });
			audit(state, { device: who.id, op: "stream", sid });
			const conn = new BridgeConnection({ socket: session.socket, sid });
			let at = since;
			conn.on("frame", (frame) => {
				if (frame.t === "hello" && since) {
					if (frame.epoch === since.epoch) conn.send({ t: "resume", op: "resume", rid: randomBytes(16).toString("hex"), ...since });
					since = undefined; // once: a refused resume is answered with another hello
				}
				if (!["hello", "snapshot", "ev"].includes(frame.t)) return;
				// A bridge may send its snapshot as well as the replay; nothing is passed on twice.
				if (frame.t === "ev" && at && frame.epoch === at.epoch && frame.seq <= at.seq) return;
				if (frame.t !== "hello") at = { epoch: frame.epoch, seq: frame.seq };
				write(frame);
			});
			conn.on("close", () => res.end());
			res.on("close", () => conn.close());
		},

		async rpc({ req, res, who, d, recheck, sid }) {
			const input = await json(req, res, limits.jsonBytes);
			const { op, rid, args } = parseRpc(input, { uploaded: (path) => isUpload(state, sid, path) });
			recheck();
			const session = findSession(sid);
			if (d.calls >= limits.deviceCalls) throw new HttpError(429, "too many requests at once");
			audit(state, { device: who.id, op, sid });
			d.calls++;
			try {
				send(req, res, 200, { ...(await call(session, who.id, op, rid, args)), rid });
			} finally {
				d.calls--;
			}
		},

		async upload({ req, res, who, d, recheck, sid }) {
			findSession(sid);
			if (!d.uploads.take() || uploading >= limits.uploads) throw new HttpError(429, "too many uploads at once");
			uploading++;
			try {
				const chunks = body(req, res, { max: limits.uploadBytes, ms: limits.uploadMs, idleMs: limits.uploadIdleMs });
				const saved = await saveUpload(state, sid, req.headers["x-filename"], chunks, { max: limits.uploadBytes, totalMax: limits.uploadTotalBytes, recheck });
				audit(state, { device: who.id, op: "upload", sid });
				send(req, res, 200, saved);
			} finally {
				uploading--;
			}
		},

		async start({ req, res, who, d, recheck }) {
			const { cwd, prompt, rid } = await json(req, res, limits.jsonBytes);
			if (prompt !== undefined && (typeof prompt !== "string" || prompt.length > 100_000 || prompt.includes("\0"))) throw new HttpError(400, "prompt must be text of at most 100000 characters");
			if (rid !== undefined && !(typeof rid === "string" && RID.test(rid))) throw new HttpError(400, "rid is not valid");
			if (typeof cwd !== "string" || !listFolders(agent, scan().sessions, env).some((f) => f.path === cwd)) throw new HttpError(403, "oppi has not been used in this folder; start it there once on the computer");
			// Otherwise the new session would run where the phone cannot see it.
			if (!readConfig(state).enabled) throw new HttpError(409, "new sessions are not shared yet. On the computer, run once: oppi remote enable");
			recheck();
			const key = rid && `${who.id} ${rid}`;
			let result = recentStarts.get(key);
			if (!result) {
				if (!d.starts.take()) throw new HttpError(429, "too many new sessions; wait a minute");
				audit(state, { device: who.id, op: "start" });
				result = start(cwd, prompt?.trim() ? prompt : undefined, who.id);
				if (key) {
					recentStarts.set(key, result);
					setTimeout(() => recentStarts.delete(key), 600_000).unref();
				}
			}
			send(req, res, 200, await result);
		},
	};

	/** The bridge remembers request ids across devices, so each device gets its own range. */
	async function call(session, deviceId, op, rid, args) {
		try {
			const { ok, error, data } = await calls.call(session, { t: op, op, ...args, rid: `${deviceId}-${rid}` });
			return { ok: ok === true, ...(error === undefined ? {} : { error }), ...(data === undefined ? {} : { data }) };
		} catch (e) {
			throw new HttpError(e.code === "timeout" ? 504 : 502, e.message);
		}
	}

	async function start(cwd, prompt, deviceId) {
		const { name, pid } = await startInTmux({ cwd, command, env });
		const attach = `On the computer: tmux attach -t ${name}`;
		const until = Date.now() + limits.startWaitMs;
		let session;
		while (!session) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			// Matched by process, which only the session that was just started can satisfy.
			session = [...scan().sessions.values()].find((s) => descendsFrom(s.info.pid, pid));
			if (session) break;
			if (!processRunning(pid)) throw new HttpError(500, "oppi stopped right after it started. Run it once in that folder on the computer to see why");
			if (Date.now() > until) throw new HttpError(504, `oppi started but has not connected yet${prompt ? ", so the first message was not sent" : ""}. ${attach}`);
		}
		const { sid } = session.info;
		if (prompt) {
			const sent = await call(session, deviceId, "send", randomBytes(16).toString("hex"), { text: prompt, files: [], deliver: "followUp" }).catch((e) => ({ error: e.message }));
			if (!sent.ok) throw new HttpError(502, `oppi started, but the first message was not delivered: ${cleanText(sent.error?.message ?? sent.error, 200)}`);
		}
		return { ok: true, sid, tmux: name };
	}

	// --- server ---

	const server = createServer({ connectionsCheckingInterval: Math.min(2000, limits.headersMs), maxHeaderSize: 16 << 10, keepAliveTimeout: 30_000 });
	server.headersTimeout = limits.headersMs;
	server.requestTimeout = limits.uploadMs + limits.headersMs;
	server.maxConnections = limits.connections;
	server.on("request", handle);
	server.on("checkContinue", handle);
	server.on("clientError", (_e, socket) => (socket.writable ? socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n") : socket.destroy()));

	const hubFile = join(state, "hub.json");
	const seenFile = join(state, "seen.json");
	const cleanups = [];
	const every = (ms, fn) => {
		const timer = setInterval(() => {
			try {
				fn();
			} catch (e) {
				once(e.message);
			}
		}, ms);
		timer.unref();
		cleanups.push(() => clearInterval(timer));
	};
	const watched = new Map();
	/** File notifications make changes immediate; the timers below are the guarantee. */
	const watchDir = (dir, fn) => {
		if (watched.has(dir) || !existsSync(dir)) return;
		try {
			const w = watch(dir, { persistent: false }, fn);
			const forget = () => (w.close(), watched.delete(dir));
			w.on("error", forget).on("change", (type) => type === "rename" && !existsSync(dir) && forget());
			watched.set(dir, w);
		} catch {}
	};
	let soon;
	const sessionsChanged = () => {
		soon ??= setTimeout(() => {
			soon = undefined;
			changes.emit("sessions");
		}, 200).unref();
	};
	const saveSeen = () => writePrivate(seenFile, Object.fromEntries(lastSeen));

	return {
		state, server,
		get port() {
			return port;
		},
		/** Rejects with code EADDRINUSE when the port is taken: something else answering there must be noticed. */
		async listen(wanted) {
			await new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen({ port: wanted, host: HOST, exclusive: true }, () => (server.off("error", reject), resolve()));
			});
			server.on("error", (e) => log(e.message));
			port = server.address().port;
			try {
				for (const [id, time] of Object.entries(JSON.parse(readFileSync(seenFile, "utf8")))) if (Number.isFinite(time)) lastSeen.set(id, time);
			} catch {}
			writePrivate(hubFile, { v: 1, pid: process.pid, port, startedAt: started });
			watchDir(state, cutRevoked);
			for (const dir of dirs) watchDir(dir, sessionsChanged);
			every(1000, cutRevoked);
			every(1000, () => {
				for (const dir of dirs) watchDir(dir, sessionsChanged);
				if (changes.listenerCount("sessions")) changes.emit("sessions");
			});
			every(60_000, saveSeen);
			every(3_600_000, () => cleanUploads(state));
			cleanUploads(state);
			return port;
		},
		async close() {
			for (const fn of cleanups) fn();
			clearTimeout(soon);
			for (const w of watched.values()) w.close();
			calls.close();
			if (port) {
				try {
					saveSeen();
				} catch {}
				unlinkQuiet(hubFile);
			}
			const closed = new Promise((resolve) => server.close(resolve));
			server.closeAllConnections();
			await closed;
		},
	};
}
