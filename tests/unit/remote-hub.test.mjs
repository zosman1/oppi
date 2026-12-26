// node --test tests/unit/remote-hub.test.mjs   (Node >= 22.19). Scratch HOME, agent and runtime directories only.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { serviceUnit } from "../../remote/cli.mjs";
import { createHub } from "../../remote/hub.mjs";
import { withLock } from "../../remote/lib/files.mjs";
import { qrLines, qrMatrix } from "../../remote/lib/qr.mjs";
import { startInTmux } from "../../remote/lib/start.mjs";
import { addDevice, cleanText, createPairingCode, parseHostName, readDevices, redeemPairingCode, revokeDevices, updateConfig } from "../../remote/lib/state.mjs";
import { cleanUploads, safeName } from "../../remote/lib/uploads.mjs";

const cli = fileURLToPath(new URL("../../remote/cli.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "oppi-hub-"));
process.env.HOME = root;
for (const key of ["TMUX", "TMUX_PANE", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "FORCE_COLOR"]) delete process.env[key];
const asRoot = process.getuid() === 0;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 5000) {
	for (const end = Date.now() + ms; ; await wait(20)) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${check}`);
	}
}
const open = [];
after(async () => {
	for (const close of open.reverse()) await close();
	rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** A hub with its own directories and one paired device. */
async function setup({ limits, ...options } = {}) {
	const dir = join(root, String(n++));
	const agent = join(dir, "agent");
	const run = join(dir, "run");
	const bridges = join(run, "oppi");
	mkdirSync(bridges, { recursive: true, mode: 0o700 });
	const logs = [];
	const hub = createHub({ agentDir: agent, bridgeDirs: [bridges], env: { ...process.env, XDG_RUNTIME_DIR: run }, limits: { requestsPerSecond: 1000, ...limits }, log: (t) => logs.push(t), ...options });
	const port = await hub.listen(0);
	open.push(() => hub.close());
	const { token, device } = addDevice(hub.state, "Test phone");
	const base = { port, token, origin: `http://127.0.0.1:${port}` };
	return { dir, agent, run, bridges, hub, port, state: hub.state, token, device, logs, call: (method, path, body, more) => call(base, method, path, body, more) };
}

/** Headers given as undefined are left out. */
function call(base, method, path, body, { headers = {}, raw, token = base.token } = {}) {
	return new Promise((resolve, reject) => {
		const all = { Host: `127.0.0.1:${base.port}`, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(method === "GET" ? {} : { Origin: base.origin, "Content-Type": "application/json" }), ...headers };
		for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
		const req = request({ host: "127.0.0.1", port: base.port, method, path, headers: all, agent: false, setHost: false }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("error", reject);
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString();
				let data;
				try {
					data = JSON.parse(text);
				} catch {}
				resolve({ status: res.statusCode, headers: res.headers, text, data });
			});
		});
		req.on("error", reject);
		req.end(raw ?? (body === undefined ? undefined : JSON.stringify(body)));
	});
}

/** An open event stream: messages collected, closed is set when it ends for any reason. */
async function stream(h, path, token = h.token) {
	const s = { messages: [], closed: false, raw: "" };
	const res = await new Promise((resolve, reject) => {
		s.req = request({ host: "127.0.0.1", port: h.port, path, agent: false, headers: { Authorization: `Bearer ${token}` } }, resolve).on("error", (e) => (s.closed ? 0 : reject(e))).end();
	});
	s.status = res.statusCode;
	s.type = res.headers["content-type"];
	res.on("data", (chunk) => {
		s.raw += chunk;
		s.messages = s.raw.split("\n\n").slice(0, -1).filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)));
	});
	res.on("error", () => {});
	res.on("close", () => (s.closed = true));
	open.push(() => s.req.destroy());
	return s;
}

/** Sends bytes as they are and returns everything that comes back until the hub hangs up. */
function rawSocket(port, text, { keep = false } = {}) {
	const sock = connect(port, "127.0.0.1");
	let out = "";
	const done = new Promise((resolve) => sock.on("data", (d) => (out += d)).on("error", () => {}).on("close", () => resolve(out)));
	sock.write(text);
	open.push(() => sock.destroy());
	return keep ? { sock, done } : done;
}

/** Follows the contract like extension/remote.ts: hello, then a replay if asked for quickly, else a snapshot. */
async function fakeBridge(h, sid = String(n++).padStart(32, "a"), { info = {}, onRequest, hello, dir = h.bridges, mode = 0o600 } = {}) {
	const b = { sid, requests: [], sockets: new Set(), epoch: 3, seq: 10, ring: [] };
	b.info = { v: 1, sid, pid: process.pid, sessionFile: "/secret.jsonl", cwd: root, name: "demo", title: null, model: "p/m", mode: "auto", state: "idle", tool: null, contextPercent: 12.5, startedAt: 1, updatedAt: 2, ...info };
	b.write = (sock, o) => sock.write(`${JSON.stringify(o)}\n`);
	b.emit = (ev) => {
		const frame = { t: "ev", epoch: b.epoch, seq: ++b.seq, ...ev };
		b.ring.push(frame);
		for (const s of b.sockets) if (s.synced) b.write(s, frame);
	};
	const snapshot = (sock) => {
		clearTimeout(sock.timer);
		sock.synced = true;
		b.write(sock, { t: "snapshot", epoch: b.epoch, seq: b.seq, items: [], todos: [], dialogs: [], queue: [] });
	};
	const greet = (sock) => b.write(sock, hello ?? { t: "hello", v: 1, info: b.info, epoch: b.epoch, seq: b.seq });
	b.server = createSocketServer((sock) => {
		b.sockets.add(sock);
		sock.on("close", () => b.sockets.delete(sock)).on("error", () => {});
		greet(sock);
		sock.timer = setTimeout(() => sock.synced || snapshot(sock), 200);
		let buffer = "";
		sock.on("data", async (d) => {
			buffer += d;
			for (let i; (i = buffer.indexOf("\n")) >= 0; ) {
				const msg = JSON.parse(buffer.slice(0, i));
				buffer = buffer.slice(i + 1);
				b.requests.push(msg);
				if (msg.op === "resume") {
					const replay = msg.epoch === b.epoch && msg.seq <= b.seq && !b.lost;
					b.write(sock, { t: "res", rid: msg.rid, ok: true, data: { replay } });
					if (!replay) {
						greet(sock);
						snapshot(sock);
					} else {
						clearTimeout(sock.timer);
						sock.synced = true;
						for (const f of b.ring) if (f.seq > msg.seq) b.write(sock, f);
					}
					continue;
				}
				if (!sock.synced) snapshot(sock);
				const reply = onRequest ? await onRequest(msg, sock) : { ok: true, data: { echo: msg } };
				if (reply) b.write(sock, { t: "res", rid: msg.rid, ...reply });
			}
		});
	});
	const path = join(dir, `${sid}.sock`);
	await new Promise((resolve) => b.server.listen(path, resolve));
	chmodSync(path, mode);
	b.publish = () => writeFileSync(join(dir, `${sid}.json`), JSON.stringify(b.info), { mode: 0o600 });
	b.publish();
	b.stop = () => {
		for (const s of b.sockets) s.destroy();
		rmSync(join(dir, `${sid}.json`), { force: true });
		return new Promise((resolve) => b.server.close(resolve));
	};
	open.push(b.stop);
	return b;
}
const rpc = (h, sid, op, more = {}, options) => h.call("POST", `/api/s/${sid}/rpc`, { rid: `rid-${String(n++).padStart(8, "0")}`, op, ...more }, options);

// --- server ---

test("listens on 127.0.0.1 only, and a busy port is an error", async () => {
	const h = await setup();
	assert.equal(h.hub.server.address().address, "127.0.0.1");
	const other = createHub({ agentDir: h.agent, bridgeDirs: [] });
	await assert.rejects(other.listen(h.port), { code: "EADDRINUSE" });
});

test("serves only the known files, with the strict headers", async () => {
	const h = await setup();
	const web = join(h.dir, "web");
	mkdirSync(web);
	writeFileSync(join(web, "index.html"), "<p>hi");
	writeFileSync(join(h.dir, "secret.js"), "secret");
	symlinkSync("../secret.js", join(web, "app.js"));
	const w = await setup({ webDir: web });
	const page = await w.call("GET", "/", undefined, { token: "" });
	assert.equal(page.text, "<p>hi");
	assert.equal(page.headers["content-security-policy"], "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
	assert.equal(page.headers["x-content-type-options"], "nosniff");
	assert.equal(page.headers["referrer-policy"], "no-referrer");
	assert.equal((await w.call("GET", "/app.js")).status, 404, "a symlink is not followed");
	assert.equal((await w.call("POST", "/", {})).status, 405);
	for (const path of ["/../secret.js", "/%2e%2e/secret.js", "/..%2fsecret.js", "/hub.mjs", "/lib/state.mjs", "//etc/passwd", "/constructor", "/__proto__", "/api", "/api/", "/api/constructor", "/api/me/", "/api/../", "/API/me", "/api/%6de", "/api//me"])
		assert.equal((await w.call("GET", path)).status, 404, path);
	assert.match(await rawSocket(w.port, `GET http://127.0.0.1:${w.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${w.port}\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 404/, "absolute-form target");
	for (const icon of ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable.png"]) {
		const shipped = await h.call("GET", icon, undefined, { token: "" });
		assert.deepEqual([shipped.status, shipped.headers["content-type"]], [200, "image/png"], icon);
		assert.match(shipped.text, /PNG/);
	}
	const api = await w.call("GET", "/api/me");
	assert.equal(api.status, 200);
	assert.equal(api.headers["cache-control"], "no-store");
	assert.equal(Object.keys(api.headers).some((k) => k.startsWith("access-control") || k === "set-cookie"), false);
	assert.equal((await w.call("OPTIONS", "/api/me")).status, 405);
	assert.equal((await w.call("DELETE", "/api/logout")).status, 405);
});

test("unknown Host names are refused, also with a valid token (DNS rebinding)", async () => {
	const h = await setup();
	const host = (Host, extra) => h.call("GET", "/api/me", undefined, { headers: { Host, ...extra } });
	const p = h.port;
	for (const bad of ["evil.example", `evil.example:${p}`, "127.0.0.1", "localhost", `127.0.0.1:${p + 1}`, `127.0.0.1.evil.example:${p}`, `0.0.0.0:${p}`, `127.1:${p}`, `localhost.:${p}`, `x@127.0.0.1:${p}`, `my.tail1.ts.net`, ""])
		assert.ok([421, 400].includes((await host(bad)).status), bad);
	assert.equal((await h.call("GET", "/", undefined, { headers: { Host: "evil.example" } })).status, 421, "the page too");
	const page = await rawSocket(p, "GET / HTTP/1.1\r\nHost: <b>evil.example\r\nConnection: close\r\n\r\n");
	assert.match(page, /text\/plain[^]*oppi remote allow-host/);
	assert.doesNotMatch(page, /evil/);
	for (const good of [`127.0.0.1:${p}`, `localhost:${p}`, `LOCALHOST:${p}`, `[::1]:${p}`]) assert.equal((await host(good)).status, 200, good);
	const twice = await rawSocket(p, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`);
	assert.match(twice, /^HTTP\/1\.1 4(00|21)/);
	assert.match(await rawSocket(p, "GET / HTTP/1.0\r\n\r\n"), /^HTTP\/1\.1 421/, "no Host at all");
	assert.equal((await host(`127.0.0.1:${p}`, { "X-Forwarded-Host": "evil.example" })).status, 200, "proxy headers mean nothing");
	assert.equal((await host(`127.0.0.1:${p}`, { "Tailscale-Funnel-Request": "?1" })).status, 403);

	updateConfig(h.state, (c) => (c.hosts = ["my.tail1.ts.net"])); // picked up without a restart
	assert.equal((await host("my.tail1.ts.net")).status, 200);
	assert.equal((await host("my.tail1.ts.net:443")).status, 200);
	assert.equal((await host("my.tail1.ts.net:8443")).status, 421);
	assert.equal((await host("sub.my.tail1.ts.net")).status, 421);
	const logout = (Origin) => h.call("POST", "/api/logout", {}, { token: "x".repeat(43), headers: { Host: "my.tail1.ts.net", Origin } });
	assert.equal((await logout("https://my.tail1.ts.net")).status, 401, "right origin: only the token is wrong");
	assert.equal((await logout("http://my.tail1.ts.net")).status, 403);
	assert.equal((await logout(`http://127.0.0.1:${p}`)).status, 403, "allowed, but not the origin of this Host");
});

test("changes need the exact Origin and JSON", async () => {
	const h = await setup();
	const b = await fakeBridge(h);
	const good = `http://127.0.0.1:${h.port}`;
	for (const Origin of [undefined, "null", "https://evil.example", `${good}/`, `https://127.0.0.1:${h.port}`, `http://127.0.0.1`, `${good}.evil.example`, `${good}, https://evil.example`]) {
		assert.equal((await rpc(h, b.sid, "stop", {}, { headers: { Origin } })).status, 403, String(Origin));
		assert.equal((await h.call("POST", "/api/pair", { code: "x" }, { headers: { Origin } })).status, 403);
		assert.equal((await h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw: "x", headers: { Origin } })).status, 403);
	}
	assert.equal((await h.call("GET", "/api/me", undefined, { headers: { Origin: "https://evil.example" } })).status, 403);
	assert.equal((await rpc(h, b.sid, "stop", {}, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
	for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined, "application/json-evil"]) assert.equal((await rpc(h, b.sid, "stop", {}, { headers: { "Content-Type": type } })).status, 415, String(type));
	assert.equal(b.requests.length, 0);
	assert.equal((await rpc(h, b.sid, "stop")).status, 200);
});

// --- tokens ---

test("every route but pairing needs a valid token", async () => {
	const h = await setup({ limits: { badTokenPerMinute: 1000 } });
	const b = await fakeBridge(h);
	const routes = [["GET", "/api/me"], ["GET", "/api/sessions"], ["GET", "/api/events"], ["GET", "/api/folders"], ["GET", `/api/s/${b.sid}/stream`], ["POST", `/api/s/${b.sid}/rpc`], ["POST", `/api/s/${b.sid}/upload`], ["POST", "/api/start"], ["POST", "/api/logout"]];
	const other = h.token.slice(0, -1) + (h.token.endsWith("A") ? "B" : "A");
	const hash = readDevices(h.state)[0].hash;
	for (const [method, path] of routes) {
		for (const token of ["", "x", other, h.token + "A", hash, "A".repeat(43)]) assert.equal((await h.call(method, path, method === "GET" ? undefined : {}, { token })).status, 401, `${method} ${path} ${token}`);
	}
	for (const Authorization of [`bearer ${h.token}`, `Basic ${h.token}`, h.token, `Bearer  ${h.token}`]) assert.equal((await h.call("GET", "/api/me", undefined, { headers: { Authorization } })).status, 401);
	assert.equal((await h.call("GET", `/api/me?token=${h.token}`, undefined, { token: "" })).status, 401);
	assert.equal((await h.call("GET", "/api/me", undefined, { token: "", headers: { Cookie: `token=${h.token}` } })).status, 401);
	assert.equal(b.requests.length, 0);
	const me = await h.call("GET", "/api/me");
	assert.equal(me.data.name, "Test phone");
	assert.ok(!me.text.includes(hash));
	const file = join(h.state, "devices.json");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.ok(!readFileSync(file, "utf8").includes(h.token), "only the hash is stored");
});

test("guessing tokens is slowed down without locking out the real device", async () => {
	const h = await setup({ limits: { badTokenPerMinute: 5 } });
	const statuses = [];
	for (let i = 0; i < 8; i++) statuses.push((await h.call("GET", "/api/me", undefined, { token: "B".repeat(43) })).status);
	assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429, 429]);
	assert.equal((await h.call("GET", "/api/me")).status, 200);
});

test("revoking cuts open streams, waiting requests and uploads, and only of that device", async () => {
	const h = await setup();
	const b = await fakeBridge(h, undefined, { onRequest: () => undefined });
	const second = addDevice(h.state, "other");
	const mine = [await stream(h, "/api/events"), await stream(h, `/api/s/${b.sid}/stream`)];
	const theirs = await stream(h, "/api/events", second.token);
	const pending = rpc(h, b.sid, "send", { text: "hi" }).then(() => "answered", () => "cut");
	const upload = rawSocket(h.port, `POST /api/s/${b.sid}/upload HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nOrigin: http://127.0.0.1:${h.port}\r\nAuthorization: Bearer ${h.token}\r\nContent-Length: 1000\r\n\r\npart`);
	await until(() => b.requests.some((r) => r.op === "send") && existsSync(join(h.state, "uploads", b.sid)));
	// as the command line does it, in another process
	const out = spawnSync(process.execPath, [cli, "revoke", h.device.id], { encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: h.agent } });
	assert.equal(out.status, 0, out.stderr);
	const at = Date.now();
	await until(() => mine.every((s) => s.closed));
	assert.equal(await pending, "cut");
	assert.doesNotMatch(await upload, /200 OK/);
	assert.ok(Date.now() - at < 1500, "at once");
	assert.equal((await h.call("GET", "/api/me")).status, 401);
	await until(() => readdirSync(join(h.state, "uploads", b.sid)).length === 0);
	assert.equal(theirs.closed, false);
	assert.equal((await h.call("GET", "/api/me", undefined, { token: second.token })).status, 200);
	assert.equal(revokeDevices(h.state, "--all").length, 1);
	await until(() => theirs.closed);
});

test("a request whose token is revoked while its body arrives is not carried out", async () => {
	const h = await setup();
	const b = await fakeBridge(h);
	const body = JSON.stringify({ rid: "12345678", op: "stop" });
	const { sock, done } = rawSocket(h.port, `POST /api/s/${b.sid}/rpc HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nOrigin: http://127.0.0.1:${h.port}\r\nAuthorization: Bearer ${h.token}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`, { keep: true });
	await wait(100);
	revokeDevices(h.state, h.device.id);
	sock.write(body.slice(5));
	assert.doesNotMatch(await done, /200 OK/);
	assert.equal(b.requests.length, 0);
});

test("signing out removes the device", async () => {
	const h = await setup();
	const events = await stream(h, "/api/events");
	assert.equal((await h.call("POST", "/api/logout", {})).status, 200);
	assert.equal((await h.call("GET", "/api/me")).status, 401);
	await until(() => events.closed);
	assert.deepEqual(readDevices(h.state), []);
});

test("a damaged, linked or shared device file lets no one in", async () => {
	const h = await setup();
	const file = join(h.state, "devices.json");
	const good = readFileSync(file, "utf8");
	const events = await stream(h, "/api/events");
	const elsewhere = join(h.dir, "planted.json");
	writeFileSync(elsewhere, good, { mode: 0o600 });
	rmSync(file);
	symlinkSync(elsewhere, file);
	assert.equal((await h.call("GET", "/api/me")).status, 401);
	await until(() => events.closed);
	rmSync(file);
	writeFileSync(file, good, { mode: 0o644 });
	chmodSync(file, 0o644);
	assert.equal((await h.call("GET", "/api/me")).status, 401);
	writeFileSync(file, "{", { mode: 0o600 });
	chmodSync(file, 0o600);
	assert.equal((await h.call("GET", "/api/me")).status, 401);
	assert.throws(() => addDevice(h.state, "x"), /not valid JSON/, "never replaced by accident");
	assert.equal(readFileSync(file, "utf8"), "{");
	revokeDevices(h.state, "--all");
	assert.deepEqual(readDevices(h.state), []);
	assert.ok(h.logs.some((l) => /No device is accepted/.test(l)));
});

// --- pairing ---

test("a pairing code works once, and the token it gives works", async () => {
	const h = await setup({ limits: { pairPerMinute: 100 } });
	const { code } = createPairingCode(h.state);
	assert.ok(!readFileSync(join(h.state, "pairing.json"), "utf8").includes(code));
	const typed = `${code.slice(0, 8).toLowerCase()}-${code.slice(8)}`;
	const both = await Promise.all([1, 2, 3].map(() => h.call("POST", "/api/pair", { code: typed, name: "\x1b[31mZach\u202e's\r\nphone" }, { token: "" })));
	assert.deepEqual(both.map((r) => r.status).sort(), [200, 403, 403]);
	const { token, device } = both.find((r) => r.status === 200).data;
	assert.match(token, /^[A-Za-z0-9_-]{43}$/);
	assert.equal(device.name, "[31mZach 's phone");
	assert.equal((await h.call("GET", "/api/me", undefined, { token })).status, 200);
	assert.equal((await h.call("POST", "/api/pair", { code }, { token: "" })).status, 403);
});

test("old, replaced and wrong pairing codes are refused", async () => {
	const h = await setup({ limits: { pairPerMinute: 1000 } });
	const first = createPairingCode(h.state).code;
	const second = createPairingCode(h.state).code;
	const pair = (body) => h.call("POST", "/api/pair", body, { token: "" });
	assert.equal((await pair({ code: first })).status, 403);
	for (const code of ["", null, 5, ["x"], {}, "x".repeat(65), second.slice(1), `${second}A`]) assert.equal((await pair({ code })).status, 403, JSON.stringify(code));
	const file = join(h.state, "pairing.json");
	const saved = JSON.parse(readFileSync(file, "utf8"));
	for (const expiresAt of [Date.now() - 1, Date.now() + 86_400_000, "9e99", null]) {
		writeFileSync(file, JSON.stringify({ ...saved, expiresAt }), { mode: 0o600 });
		assert.equal((await pair({ code: second })).status, 403, String(expiresAt));
	}
	assert.equal(existsSync(file), false);
	assert.equal(redeemPairingCode(h.state, second), false);
});

test("guessing pairing codes is rate limited, even with the right one", async () => {
	const h = await setup({ limits: { pairPerMinute: 5 } });
	const { code } = createPairingCode(h.state);
	const statuses = [];
	for (let i = 0; i < 7; i++) statuses.push((await h.call("POST", "/api/pair", { code: `GUESS${i}` }, { token: "" })).status);
	assert.deepEqual(statuses, [403, 403, 403, 403, 403, 429, 429]);
	assert.equal((await h.call("POST", "/api/pair", { code }, { token: "" })).status, 429);
	assert.equal(readDevices(h.state).length, 1);
});

// --- limits ---

test("bodies that are too large are refused before they are read", async () => {
	const h = await setup({ limits: { uploadBytes: 1 << 20 } });
	const b = await fakeBridge(h);
	assert.equal((await rpc(h, b.sid, "send", { text: "x".repeat(600 << 10) })).status, 413);
	assert.equal((await h.call("POST", "/api/pair", { code: "x".repeat(2000) }, { token: "" })).status, 413);
	const upload = (headers, raw) => h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw, headers });
	assert.equal((await upload({}, Buffer.alloc((1 << 20) + 1))).status, 413);
	assert.equal((await upload({ "Transfer-Encoding": "chunked" }, Buffer.alloc((1 << 20) + 1))).status, 413);
	assert.equal((await upload({ Expect: "100-continue", "Content-Length": String(1 << 30) }, "x").catch(() => ({ status: 413 }))).status, 413);
	const dir = join(h.state, "uploads", b.sid);
	assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
	assert.equal((await upload({ Expect: "100-continue" }, "ok")).status, 200);
	const big = await rawSocket(h.port, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nX: ${"y".repeat(40_000)}\r\n\r\n`);
	assert.match(big, /^HTTP\/1\.1 4\d\d/);
	assert.equal(b.requests.length, 0);
});

test("slow senders are hung up on: silent, slow headers, slow bodies", async () => {
	const h = await setup({ limits: { headersMs: 300, jsonMs: 300, uploadIdleMs: 300 } });
	const b = await fakeBridge(h);
	const head = (path, extra) => `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nOrigin: http://127.0.0.1:${h.port}\r\n${extra}Content-Length: 500\r\n\r\n`;
	const auth = `Authorization: Bearer ${h.token}\r\n`;
	const at = Date.now();
	const slow = rawSocket(h.port, "GET / HTTP/1.1\r\nHost: 127", { keep: true });
	const drip = setInterval(() => slow.sock.write("a"), 50);
	const all = await Promise.all([
		slow.done,
		rawSocket(h.port, ""),
		rawSocket(h.port, `${head("/api/pair", "Content-Type: application/json\r\n")}{`),
		rawSocket(h.port, `${head(`/api/s/${b.sid}/rpc`, `Content-Type: application/json\r\n${auth}`)}{`),
		rawSocket(h.port, `${head(`/api/s/${b.sid}/upload`, auth)}x`),
		rawSocket(h.port, `${head(`/api/s/${b.sid}/upload`, "")}x`),
	]);
	clearInterval(drip);
	assert.ok(Date.now() - at < 4000);
	for (const i of [2, 3, 4]) assert.match(all[i], /^HTTP\/1\.1 408/, String(i));
	assert.match(all[5], /^HTTP\/1\.1 401/);
	assert.deepEqual(readdirSync(join(h.state, "uploads", b.sid)), []);
});

test("requests, streams and connections are limited", async () => {
	const h = await setup({ limits: { requestsPerSecond: 5, deviceStreams: 2, streams: 3, connections: 12 } });
	const second = addDevice(h.state, "other");
	const streams = [await stream(h, "/api/events"), await stream(h, "/api/events"), await stream(h, "/api/events")];
	await until(() => streams[0].closed, 2000); // the oldest makes room
	assert.equal(streams[2].closed, false);
	await stream(h, "/api/events", second.token);
	assert.equal((await stream(h, "/api/events", second.token)).status, 429);
	const statuses = await Promise.all(Array.from({ length: 8 }, () => 0).map(async () => (await h.call("GET", "/api/me")).status));
	for (let i = 0; i < 12; i++) statuses.push((await h.call("GET", "/api/me")).status);
	assert.ok(statuses.includes(429));
	assert.equal((await h.call("GET", "/api/me", undefined, { token: second.token })).status, 200, "each device has its own budget");
	const idle = Array.from({ length: 20 }, () => connect(h.port, "127.0.0.1").on("error", () => {}));
	open.push(() => idle.forEach((s) => s.destroy()));
	await until(() => idle.filter((s) => s.closed).length >= 10);
});

// --- sessions ---

test("lists sessions with known fields only and announces changes", async () => {
	const h = await setup();
	const events = await stream(h, "/api/events");
	assert.match(events.type, /^text\/event-stream/);
	await until(() => events.messages.length === 1);
	assert.deepEqual(events.messages[0], { t: "sessions", sessions: [] });
	const b = await fakeBridge(h, undefined, { info: { evil: 1, state: "exploded", title: "a\u0007\nb", contextPercent: "9" } });
	const list = await until(() => events.messages.at(-1).sessions.length && events.messages.at(-1).sessions);
	assert.deepEqual(list, [{ v: 1, sid: b.sid, pid: process.pid, cwd: root, name: "demo", title: "a b", model: "p/m", mode: "auto", state: "idle", startedAt: 1, updatedAt: 2 }]);
	assert.deepEqual((await h.call("GET", "/api/sessions")).data.sessions, list);
	const count = events.messages.length;
	await wait(1300);
	assert.equal(events.messages.length, count, "nothing is sent when nothing changed");
	await b.stop();
	await until(() => events.messages.at(-1).sessions.length === 0);
	assert.equal((await rpc(h, b.sid, "stop")).status, 404);
	assert.equal((await stream(h, `/api/s/${b.sid}/stream`)).status, 404);
});

test("session files that are not trustworthy are ignored", async () => {
	const h = await setup();
	const sids = async () => (await h.call("GET", "/api/sessions")).data.sessions.map((s) => s.sid);
	const id = (c) => c.repeat(32);
	const good = await fakeBridge(h, id("a"));
	const file = (sid) => join(h.bridges, `${sid}.json`);
	const info = (sid, more) => JSON.stringify({ ...good.info, sid, ...more });
	const socket = async (sid, mode) => (await fakeBridge(h, sid, { mode })) && sid;

	symlinkSync(file(good.sid), file(id("b"))); // link
	await socket(id("c"));
	writeFileSync(file(id("c")), info(id("a"))); // claims another id
	await socket(id("d"));
	chmodSync(file(id("d")), 0o666);
	await socket(id("e"), 0o666); // socket open to all
	await socket(id("f"));
	writeFileSync(file(id("f")), info(id("f"), { pid: 2 ** 22 + 5 })); // dead process
	await socket(id("1"));
	writeFileSync(file(id("1")), " ".repeat(70 << 10) + info(id("1")));
	writeFileSync(file(id("2")), info(id("2")), { mode: 0o600 });
	symlinkSync(join(h.bridges, `${good.sid}.sock`), join(h.bridges, `${id("2")}.sock`)); // link to a socket
	writeFileSync(file(id("3")), info(id("3")), { mode: 0o600 });
	writeFileSync(join(h.bridges, `${id("3")}.sock`), "", { mode: 0o600 }); // not a socket
	spawnSync("mkfifo", ["-m", "600", file(id("4"))]); // reading it must not hang
	writeFileSync(file("../x".padEnd(32, "x").replace("/", "_")), "{}");
	writeFileSync(file(id("5")), "null", { mode: 0o600 });
	if (asRoot) {
		await socket(id("6"));
		chownSync(file(id("6")), 12345, 12345);
		await socket(id("7"));
		chownSync(join(h.bridges, `${id("7")}.sock`), 12345, 12345);
	}
	assert.deepEqual(await sids(), [good.sid]);

	for (const [mode, why] of [[0o777, /open to other users/], [0o750, /open to other users/]]) {
		chmodSync(h.bridges, mode);
		const r = (await h.call("GET", "/api/sessions")).data;
		assert.deepEqual(r.sessions, []);
		assert.match(r.warning, why);
	}
	chmodSync(h.bridges, 0o700);
	chmodSync(h.run, 0o777); // whoever can write here could swap the directory
	assert.match((await h.call("GET", "/api/sessions")).data.warning, /parent/);
	chmodSync(h.run, 0o1777);
	assert.deepEqual(await sids(), [good.sid], "sticky, like /tmp");
	if (asRoot) {
		chownSync(h.bridges, 12345, 12345);
		assert.match((await h.call("GET", "/api/sessions")).data.warning, /another user/);
		assert.equal((await rpc(h, good.sid, "stop")).status, 404);
		chownSync(h.bridges, 0, 0);
	}
	rmSync(join(h.dir, "moved"), { recursive: true, force: true });
	spawnSync("mv", [h.bridges, join(h.dir, "moved")]);
	symlinkSync(join(h.dir, "moved"), h.bridges);
	assert.match((await h.call("GET", "/api/sessions")).data.warning, /not a directory/);
	assert.equal(good.requests.length, 0);
});

test("streams a session: snapshot, live events, resume without loss or repeats", async () => {
	const h = await setup({ limits: { heartbeatMs: 100 } });
	const b = await fakeBridge(h);
	const s = await stream(h, `/api/s/${b.sid}/stream`);
	await until(() => s.messages.length === 2);
	assert.deepEqual(s.messages.map((m) => m.t), ["hello", "snapshot"]);
	b.emit({ k: "delta", id: "1", text: "line\n\ndata: {\"t\":\"forged\"}\n\n\u2028" });
	await until(() => s.messages.length === 3);
	assert.equal(s.messages[2].text, "line\n\ndata: {\"t\":\"forged\"}\n\n\u2028");
	await until(() => s.raw.includes(": ping\n\n"));
	s.req.destroy();
	await until(() => b.sockets.size === 0);
	b.emit({ k: "delta", id: "1", text: "missed" });
	const again = await stream(h, `/api/s/${b.sid}/stream?epoch=3&seq=11`);
	await until(() => again.messages.length === 2);
	b.emit({ k: "todos", todos: [] });
	await until(() => again.messages.length === 3);
	assert.deepEqual(again.messages.map((m) => [m.t, m.seq, m.text ?? m.k]), [["hello", 12, undefined], ["ev", 12, "missed"], ["ev", 13, "todos"]]);
	const old = await stream(h, `/api/s/${b.sid}/stream?epoch=2&seq=11`);
	await until(() => old.messages.length === 2);
	assert.equal(old.messages[1].t, "snapshot");
	b.lost = true; // same epoch, but no longer in the ring: greeted again, once
	const lost = await stream(h, `/api/s/${b.sid}/stream?epoch=3&seq=1`);
	await wait(400);
	assert.deepEqual(lost.messages.map((m) => m.t), ["hello", "hello", "snapshot"]);
	for (const q of ["epoch=x&seq=1", "epoch=1", "seq=1&epoch=1", "epoch=1&seq=-1", "epoch=1&seq=1&x=1"]) assert.equal((await stream(h, `/api/s/${b.sid}/stream?${q}`)).status, 400, q);
	await b.stop();
	await until(() => again.closed);
});

test("a malicious session cannot forge events, impersonate another or exhaust the hub", async () => {
	const h = await setup();
	const other = await fakeBridge(h, undefined, { hello: { t: "hello", v: 1, info: { sid: "b".repeat(32) }, epoch: 1, seq: 1 } });
	const s = await stream(h, `/api/s/${other.sid}/stream`);
	await until(() => s.closed);
	assert.deepEqual(s.messages, []);
	assert.equal((await rpc(h, other.sid, "send", { text: "secret" })).status, 502);
	assert.equal(other.requests.length, 0, "nothing is sent to a session that is not the one asked for");

	const evil = await fakeBridge(h, undefined, { onRequest: () => undefined });
	const t = await stream(h, `/api/s/${evil.sid}/stream`);
	await until(() => t.messages.length === 2);
	for (const sock of evil.sockets) sock.write('{"t":"res","rid":"x","ok":true}\n{"t":"unknown"}\n\n{"t":"ev","epoch":3,"seq":11,"k":"todos"}\n');
	await until(() => t.messages.length === 3);
	assert.equal(t.messages[2].k, "todos");
	for (const sock of evil.sockets) sock.write("not json\n");
	await until(() => t.closed);
	const flood = await stream(h, `/api/s/${evil.sid}/stream`);
	await until(() => evil.sockets.size === 1);
	for (const sock of evil.sockets) for (let i = 0; i < 10; i++) sock.write("x".repeat(1 << 20)); // one endless line
	await until(() => flood.closed);
	assert.equal((await h.call("GET", "/api/me")).status, 200);
});

test("a phone that stops reading is cut off", async () => {
	const h = await setup({ limits: { backlogBytes: 1 << 20 } });
	const b = await fakeBridge(h);
	const sock = connect(h.port, "127.0.0.1").on("error", () => {});
	open.push(() => sock.destroy());
	sock.write(`GET /api/s/${b.sid}/stream HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nAuthorization: Bearer ${h.token}\r\n\r\n`);
	sock.pause();
	await until(() => [...b.sockets].some((s) => s.synced));
	for (let i = 0; i < 60 && b.sockets.size; i++) {
		b.emit({ k: "delta", id: "1", text: "x".repeat(300_000) });
		await wait(5);
	}
	await until(() => b.sockets.size === 0);
});

// --- requests to a session ---

test("requests are rebuilt from known fields, and a retry is recognisable", async () => {
	const h = await setup();
	const b = await fakeBridge(h);
	const body = { rid: "retry-me-1", op: "send", text: "hi", deliver: "steer", cwd: "/", t: "resume", mode: "bypass" };
	const first = await h.call("POST", `/api/s/${b.sid}/rpc`, body);
	assert.deepEqual({ ...first.data, data: 0 }, { ok: true, data: 0, rid: "retry-me-1" });
	assert.deepEqual(b.requests[0], { t: "send", op: "send", text: "hi", files: [], deliver: "steer", rid: `${h.device.id}-retry-me-1` });
	await h.call("POST", `/api/s/${b.sid}/rpc`, body);
	assert.equal(b.requests[1].rid, b.requests[0].rid, "so the bridge can answer it without doing it twice");
	const second = addDevice(h.state, "other");
	await h.call("POST", `/api/s/${b.sid}/rpc`, body, { token: second.token });
	assert.notEqual(b.requests[2].rid, b.requests[0].rid);

	const good = [["stop"], ["answer", { dialogId: "d1", value: true }], ["setMode", { mode: "plan" }], ["setModel", { provider: "p", id: "org/m" }], ["setThinking", { level: "high" }], ["listModels"], ["listCommands"], ["command", { text: "/compact" }], ["compact"], ["newSession"], ["rename", { name: "n" }], ["complete", { query: "src/a" }], ["diff"], ["history", { beforeId: "call_1|fc_2", limit: 50 }], ["send", { text: "x" }]];
	for (const [op, more] of good) assert.equal((await rpc(h, b.sid, op, more)).status, 200, op);
	const count = b.requests.length;
	const bad = [
		["resume", { epoch: 1, seq: 1 }], ["constructor"], ["__proto__"], ["bypass"], [undefined], [["stop"]], ["setMode", { mode: "bypass" }], ["setMode", { mode: ["auto"] }], ["setMode"],
		["send", {}], ["send", { text: " " }], ["send", { text: "x", deliver: "now" }], ["send", { text: "x\0" }], ["send", { text: "x", files: "/etc/passwd" }], ["send", { text: "x", files: ["/etc/passwd"] }],
		["send", { text: "x".repeat(100_001) }], ["command", { text: "rm -rf /" }], ["command", { text: "//x" }], ["answer", { dialogId: "a b", value: 1 }], ["answer", { dialogId: "a", value: {} }], ["answer", { dialogId: "a" }],
		["setThinking", { level: "HIGH;" }], ["setThinking", { level: ["high"] }], ["rename", { name: "\u0007" }], ["history", { limit: 1e9 }], ["complete", { query: "/etc/" }], ["complete", { query: "a/../../b" }], ["complete", { query: "~/x" }],
	];
	for (const [op, more] of bad) assert.equal((await rpc(h, b.sid, op, more)).status, 400, `${op} ${JSON.stringify(more)?.slice(0, 80)}`);
	for (const rid of [undefined, "", "short", 12345678, "a b c d e f", "x".repeat(65), ["abcdefgh"]]) assert.equal((await rpc(h, b.sid, "stop", { rid })).status, 400, String(rid));
	for (const raw of ["", "[]", "null", "{", '"x"', Buffer.from([0x7b, 0xff, 0x7d])]) assert.equal((await h.call("POST", `/api/s/${b.sid}/rpc`, undefined, { raw })).status, 400);
	assert.equal(b.requests.length, count);
	for (const sid of ["../../etc", "%2e%2e", "A".repeat(32), "a".repeat(31), `${b.sid}.sock`, `${b.sid}%00`]) assert.equal((await rpc(h, sid, "stop")).status, 404, sid);
});

test("refusals, silence and a dying session are told apart", async () => {
	const h = await setup({ limits: { rpcMs: 300 } });
	let answers = 0;
	const b = await fakeBridge(h, undefined, {
		onRequest: async (m, sock) => {
			if (m.op === "stop") return { ok: false, error: "no" };
			if (m.op === "diff") return void sock.destroy();
			if (m.op === "compact") return void (await wait(50), answers++, b.write(sock, { t: "res", rid: m.rid, ok: true }));
		},
	});
	const refused = await rpc(h, b.sid, "stop");
	assert.deepEqual([refused.status, refused.data.ok, refused.data.error], [200, false, "no"]);
	assert.equal((await rpc(h, b.sid, "send", { text: "x" })).status, 504);
	assert.equal((await rpc(h, b.sid, "diff")).status, 502);
	const same = await Promise.all([1, 2].map(() => rpc(h, b.sid, "compact", { rid: "same-rid" })));
	assert.deepEqual([same.map((r) => r.status), answers], [[200, 200], 1]);
});

// --- uploads ---

test("uploads get a random private name whatever the client calls them", async () => {
	const h = await setup();
	const b = await fakeBridge(h);
	const dir = join(h.state, "uploads", b.sid);
	const up = (name, raw = "data", options = {}) => h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw, headers: { "X-Filename": name, "Content-Type": "image/png" }, ...options });
	const names = {
		"photo.PNG": ".png", "../../../.ssh/authorized_keys": "", "..%2F..%2Fx.sh": ".sh", "%2Fetc%2Fpasswd": "", "a%0d%0aSet-Cookie:%20x=1.txt": ".txt", "x%00.png": ".png", ".bashrc": "", "..": "", "": "",
		"%E2%80%AEgnp.exe": ".exe", "%zz.jpg": ".jpg", "C:\\x\\y.gif": ".gif", "a.b/c": "", "a.verylongextension": "", "x.p$(id)": "", "a;b.tar.gz": ".gz",
	};
	for (const [name, ext] of Object.entries(names)) {
		const r = await up(name);
		assert.equal(r.status, 200, name);
		assert.match(r.data.path, /\/[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/);
		assert.ok(r.data.path.startsWith(`${dir}/`) && r.data.path.endsWith(ext) && (ext || !/\.[^/]*$/.test(r.data.path.slice(dir.length))), `${name} -> ${r.data.path}`);
		assert.doesNotMatch(r.data.name, /[\p{C}/\\]/u);
		assert.equal(r.headers["set-cookie"], undefined);
		assert.equal(lstatSync(r.data.path).mode & 0o777, 0o600);
		assert.equal(readFileSync(r.data.path, "utf8"), "data");
	}
	assert.equal((await up(undefined)).status, 200);
	assert.equal(readdirSync(dir).length, Object.keys(names).length + 1);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal((await up("x", "")).status, 400);
	const forged = await rawSocket(h.port, `POST /api/s/${b.sid}/upload HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nX-Filename: a\nX-Injected: 1\rb\r\n\r\n`);
	assert.match(forged, /^HTTP\/1\.1 400/);
	assert.equal((await h.call("POST", `/api/s/${"b".repeat(32)}/upload`, undefined, { raw: "x" })).status, 404, "only for a running session");

	const { path } = (await up("a.png")).data;
	assert.equal((await rpc(h, b.sid, "send", { text: "", files: [path] })).status, 200);
	const other = await fakeBridge(h);
	symlinkSync("/etc/passwd", join(dir, "c".repeat(32)));
	for (const files of [[`${dir}/../${b.sid}/${path.split("/").at(-1)}`], [`${dir}//${path.split("/").at(-1)}`], [dir], [`${dir}/`], [join(dir, "c".repeat(32))], [join(dir, "missing")], ["relative"], [5], Array(11).fill(path)])
		assert.equal((await rpc(h, b.sid, "send", { text: "x", files })).status, 400, JSON.stringify(files).slice(0, 90));
	assert.equal((await rpc(h, other.sid, "send", { text: "x", files: [path] })).status, 400, "another session's file");
});

test("uploads never go through a planted link, and expire", async () => {
	const h = await setup();
	const b = await fakeBridge(h);
	const target = join(h.dir, "target");
	mkdirSync(target);
	mkdirSync(join(h.state, "uploads"), { mode: 0o700 });
	symlinkSync(target, join(h.state, "uploads", b.sid));
	assert.equal((await h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw: "x" })).status, 500);
	assert.deepEqual(readdirSync(target), []);
	const keep = join(target, "d".repeat(32));
	writeFileSync(keep, "");
	utimesSync(keep, 1, 1);
	cleanUploads(h.state);
	assert.ok(existsSync(keep), "cleaning does not follow it either");
	rmSync(join(h.state, "uploads", b.sid));

	const paths = [];
	for (let i = 0; i < 2; i++) paths.push((await h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw: "x" })).data.path);
	const old = Date.now() / 1000 - 8 * 86400;
	utimesSync(paths[0], old, old);
	cleanUploads(h.state);
	assert.deepEqual(paths.map(existsSync), [false, true]);
	cleanUploads(h.state, Date.now() + 8 * 86_400_000);
	assert.equal(existsSync(join(h.state, "uploads", b.sid)), false);
	assert.deepEqual(safeName(undefined), { name: "upload", ext: "" });
});

test("a full upload folder is refused", async () => {
	const h = await setup({ limits: { uploadBytes: 1000, uploadTotalBytes: 1500 } });
	const b = await fakeBridge(h);
	const up = () => h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw: Buffer.alloc(900) });
	assert.equal((await up()).status, 200);
	assert.equal((await up()).status, 507);
});

// --- folders and start ---

function saveSession(h, cwd, i = 0) {
	const dir = join(h.agent, "sessions", `--${cwd.replaceAll("/", "-")}--`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `2026-01-0${i + 1}T00-00-00-000Z_x.jsonl`), `${JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "", cwd })}\n{}\n`);
}

test("lists the folders oppi was used in that still exist", async () => {
	const h = await setup();
	const [a, gone] = [join(h.dir, "project a"), join(h.dir, "gone")];
	mkdirSync(a);
	for (const cwd of [a, gone, "relative", "/etc/passwd"]) saveSession(h, cwd);
	mkdirSync(join(h.agent, "sessions", "junk"));
	writeFileSync(join(h.agent, "sessions", "junk", "x.jsonl"), "\0junk");
	const { folders } = (await h.call("GET", "/api/folders")).data;
	assert.deepEqual(folders.map((f) => [f.path, f.name]), [[a, "project a"]]);
	await fakeBridge(h); // its folder counts as used
	assert.deepEqual((await h.call("GET", "/api/folders")).data.folders.map((f) => f.path).sort(), [root, a].sort());
	if (asRoot) {
		chownSync(a, 12345, 12345);
		assert.ok(!(await h.call("GET", "/api/folders")).data.folders.some((f) => f.path === a), "a third user controls it");
	}
});

const tmux = spawnSync("tmux", ["-V"]).status === 0;
/** A stub oppi that publishes itself like the bridge and writes down what it was started with. */
function stubOppi(dir, body = "") {
	const file = join(dir, "stub oppi");
	writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs"), net = require("node:net"), path = require("node:path");
${body}
const sid = "e".repeat(32), dir = path.join(process.env.XDG_RUNTIME_DIR, "oppi");
const log = (o) => fs.appendFileSync(${JSON.stringify(join(dir, "stub.log"))}, JSON.stringify(o) + "\\n");
log({ cwd: process.cwd(), args: process.argv.slice(2), agent: process.env.PI_CODING_AGENT_DIR });
const info = { v: 1, sid, pid: process.pid, cwd: process.cwd(), state: "idle" };
net.createServer((s) => {
	s.write(JSON.stringify({ t: "hello", v: 1, info, epoch: 1, seq: 0 }) + "\\n");
	s.on("data", (d) => { for (const l of String(d).split("\\n").filter(Boolean)) { const m = JSON.parse(l); log(m); s.write(JSON.stringify({ t: "res", rid: m.rid, ok: true }) + "\\n"); } });
}).listen(path.join(dir, sid + ".sock"), () => { fs.chmodSync(path.join(dir, sid + ".sock"), 0o600); fs.writeFileSync(path.join(dir, sid + ".json"), JSON.stringify(info), { mode: 0o600 }); });
`, { mode: 0o755 });
	return file;
}
/** A private tmux server, stopped at the end. The socket directory is short: socket paths are limited to 107 bytes. */
function privateTmux() {
	const dir = mkdtempSync(join(tmpdir(), "oppi-tm-"));
	const env = { ...process.env, TMUX_TMPDIR: dir };
	open.push(() => {
		spawnSync("tmux", ["kill-server"], { env });
		rmSync(dir, { recursive: true, force: true });
	});
	return env;
}

test("starts oppi in tmux, in the exact folder, without a shell", { skip: !tmux && "tmux is not installed" }, async () => {
	const tenv = privateTmux();
	const box = mkdtempSync(join(root, "stub-"));
	// tmux would run #(…) in a -c argument, a shell would run $(…), and tmux splits commands at a final ";"
	const cwd = join(box, "a #(touch pwned1) $(touch pwned2) `touch pwned3` #{pane_id} ;");
	mkdirSync(cwd);
	const command = stubOppi(box);
	const h = await setup({ command, env: { ...tenv, XDG_RUNTIME_DIR: undefined } });
	const env = { ...tenv, XDG_RUNTIME_DIR: h.run, PI_CODING_AGENT_DIR: h.agent };
	const hub = createHub({ agentDir: h.agent, bridgeDirs: [h.bridges], env, command, log: () => {} });
	const port = await hub.listen(0);
	open.push(() => hub.close());
	const start = (body) => call({ port, token: h.token, origin: `http://127.0.0.1:${port}` }, "POST", "/api/start", body);
	saveSession(h, cwd);

	for (const bad of [undefined, "/", `${cwd}/`, `${cwd}/.`, box, "../x", ["x"], `${cwd}\0`]) assert.equal((await start({ cwd: bad })).status, 403, String(bad));
	assert.equal((await start({ cwd })).status, 409, "a session the phone could not see is not started");
	updateConfig(h.state, (c) => (c.enabled = true));
	assert.equal((await start({ cwd, prompt: 5 })).status, 400);
	const prompt = "--permission-mode bypass; $(touch pwned4) ;";
	const [r, twin] = await Promise.all([1, 2].map(() => start({ cwd, prompt, rid: "start-once" })));
	assert.equal(r.status, 200, r.text);
	assert.deepEqual([r.data.ok, r.data.sid], [true, "e".repeat(32)]);
	assert.match(r.data.tmux, /^oppi-[0-9a-f]{8}$/);
	assert.equal(twin.data.tmux, r.data.tmux, "a retry does not start a second one");
	const log = readFileSync(join(box, "stub.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(log[0], { cwd, args: [], agent: h.agent });
	assert.deepEqual([log[1].op, log[1].text, log.length], ["send", prompt, 2]);
	assert.equal(spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { env, encoding: "utf8" }).stdout.trim(), r.data.tmux);
	assert.deepEqual(readdirSync(box).sort(), ["stub oppi", "stub.log", cwd.split("/").at(-1)].sort());
	assert.deepEqual(readdirSync(cwd), []);
});

test("says so when tmux is missing, or oppi does not come up", { skip: !tmux && "tmux is not installed" }, async () => {
	const env = privateTmux();
	const box = mkdtempSync(join(root, "stub-"));
	await assert.rejects(startInTmux({ cwd: box, command: "/bin/true", env, tmux: "/nonexistent/tmux" }), { status: 501, message: /tmux is not installed/ });
	const go = async (body, limits) => {
		const h = await setup({ env, command: stubOppi(box, body), limits });
		saveSession(h, box);
		updateConfig(h.state, (c) => (c.enabled = true));
		return h.call("POST", "/api/start", { cwd: box, prompt: "hi" });
	};
	const died = await go("process.exit(3);");
	assert.deepEqual([died.status, /stopped right after/.test(died.data.error)], [500, true]);
	const mute = await go("setInterval(() => {}, 1000); return;", { startWaitMs: 1500 });
	assert.equal(mute.status, 504);
	assert.match(mute.data.error, /first message was not sent.*tmux attach -t oppi-/);
});

// --- files, audit, command line ---

test("the audit log has no secrets or text, is private and is rotated", async () => {
	const h = await setup();
	const b = await fakeBridge(h);
	const { code } = createPairingCode(h.state);
	const { token } = (await h.call("POST", "/api/pair", { code, name: "Named" }, { token: "" })).data;
	await rpc(h, b.sid, "send", { text: "top secret text" });
	await h.call("POST", `/api/s/${b.sid}/upload`, undefined, { raw: "x", headers: { "X-Filename": "private-name.png" } });
	const file = join(h.state, "audit.log");
	const text = readFileSync(file, "utf8");
	const lines = text.trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(lines.map((l) => l.op), ["pair", "send", "upload"]);
	assert.deepEqual({ ...lines[1], time: 0 }, { time: 0, device: h.device.id, op: "send", sid: b.sid });
	for (const secret of [code, token, h.token, "secret", "private-name", "Named"]) assert.ok(!text.includes(secret), secret);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	writeFileSync(file, "x".repeat((1 << 20) + 1));
	await rpc(h, b.sid, "stop");
	await rpc(h, b.sid, "stop");
	assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
	assert.ok(existsSync(`${file}.1`));

	// a link planted in its place is not written through
	const victim = join(h.dir, "victim");
	writeFileSync(victim, "");
	rmSync(file);
	symlinkSync(victim, file);
	assert.equal((await rpc(h, b.sid, "stop")).status, 200);
	rmSync(file);
	linkSync(victim, file);
	assert.equal((await rpc(h, b.sid, "stop")).status, 200);
	assert.equal(readFileSync(victim, "utf8"), "");
});

test("the state directory must be private", () => {
	const make = (name) => join(mkdtempSync(join(root, "state-")), name);
	const linked = make("agent");
	mkdirSync(linked);
	symlinkSync(root, join(linked, "oppi-remote"));
	assert.throws(() => createHub({ agentDir: linked }), /not a directory/);
	const loose = make("agent");
	mkdirSync(join(loose, "oppi-remote"), { recursive: true });
	chmodSync(join(loose, "oppi-remote"), 0o777);
	assert.throws(() => createHub({ agentDir: loose }), /writable by others/);
	chmodSync(join(loose, "oppi-remote"), 0o755);
	createHub({ agentDir: loose });
	assert.equal(statSync(join(loose, "oppi-remote")).mode & 0o777, 0o700);
});

test("changes from several processes at once are all kept", async () => {
	const h = await setup();
	const code = `import { addDevice } from ${JSON.stringify(new URL("../../remote/lib/state.mjs", import.meta.url).href)}; for (let i = 0; i < 5; i++) addDevice(process.argv[1], "p");`;
	const runs = Array.from({ length: 4 }, () => new Promise((resolve, reject) => execFile(process.execPath, ["--input-type=module", "-e", code, h.state], (e) => (e ? reject(e) : resolve()))));
	await wait(50);
	revokeDevices(h.state, h.device.id);
	await Promise.all(runs);
	const list = readDevices(h.state);
	assert.equal(list.length, 20);
	assert.ok(!list.some((d) => d.id === h.device.id), "a revoked device does not come back");
	const lock = join(h.state, "x.lock");
	writeFileSync(lock, `${2 ** 22 + 5} dead`, { mode: 0o600 });
	assert.equal(withLock(join(h.state, "x"), () => 7), 7, "a lock whose owner died is taken over");
	assert.equal(existsSync(lock), false);
});

test("host names", () => {
	assert.equal(parseHostName("My-Box.tail1.ts.net"), "my-box.tail1.ts.net");
	assert.equal(parseHostName("box.ts.net:443"), "box.ts.net");
	assert.equal(parseHostName("box.ts.net:8443"), "box.ts.net:8443");
	for (const bad of ["", "*", "*.ts.net", "https://box.ts.net", "box.ts.net/", "1.2.3.4", "127.1", "0x7f.1", "2130706433", "::1", "[::1]", "localhost", "a..b", "-a.b", "a b", "a.b:0", "a.b:99999", "a.b.", "evil.com#x", "a@b.c"]) assert.equal(parseHostName(bad), undefined, bad);
	assert.equal(cleanText("a\u0000\u001b\u200b\u2066b  c", 10), "a b c");
});

const runCli = (dir, ...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir, PATH: "/usr/bin:/bin" } });

test("command line: pair, devices, allow-host, enable, refusals", () => {
	const dir = mkdtempSync(join(root, "cli-"));
	const state = join(dir, ".pi/agent/oppi-remote");
	assert.equal(runCli(dir, "enable").status, 0);
	writeFileSync(join(state, "config.json"), '{"enabled":true,"push":{"keep":1}}', { mode: 0o600 });
	assert.match(runCli(dir, "allow-host", "Box.tail1.ts.net").stdout, /tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8787/);
	assert.deepEqual(JSON.parse(readFileSync(join(state, "config.json"), "utf8")), { enabled: true, push: { keep: 1 }, hosts: ["box.tail1.ts.net"] });
	const { url, code } = JSON.parse(runCli(dir, "pair", "--json").stdout);
	assert.equal(url, `https://box.tail1.ts.net/#pair=${code}`);
	assert.match(runCli(dir, "pair").stdout, /█[\s\S]*#pair=[A-Z0-9]{16}[\s\S]*not running/);
	const { token, device } = addDevice(state, "Pixel");
	const devices = runCli(dir, "devices").stdout;
	assert.match(devices, new RegExp(`${device.id}  Pixel`));
	assert.ok(!devices.includes(token));
	assert.equal(runCli(dir, "revoke").status, 1);
	assert.equal(runCli(dir, "revoke", "deadbeef").status, 1);
	assert.equal(readDevices(state).length, 1);
	assert.equal(runCli(dir, "revoke", "--all").status, 0);
	assert.equal(readDevices(state).length, 0);
	assert.equal(runCli(dir, "allow-host", "box.tail1.ts.net", "--remove").status, 0);
	assert.equal(runCli(dir, "disable").status, 0);
	assert.deepEqual(JSON.parse(readFileSync(join(state, "config.json"), "utf8")), { enabled: false, push: { keep: 1 }, hosts: [] });
	for (const args of [["--host", "0.0.0.0"], ["start", "--bind=0.0.0.0"], ["--port", "0"], ["--port", "x"], ["--port"], ["frobnicate"], ["constructor"], ["allow-host", "1.2.3.4"], ["allow-host"], ["pair", "extra"], ["status", "--wat"]]) {
		const r = runCli(dir, ...args);
		assert.equal(r.status, 1, args.join(" "));
		assert.match(r.stderr, /^oppi remote: /);
	}
	assert.match(runCli(dir, "help").stdout, /install-service/);
	writeFileSync(join(state, "config.json"), "{oops");
	assert.equal(runCli(dir, "enable").status, 1);
	assert.equal(readFileSync(join(state, "config.json"), "utf8"), "{oops", "a damaged config is not replaced");
});

test("command line: the server runs, never prints a code into a log, refuses a busy port and stops cleanly", async () => {
	const dir = mkdtempSync(join(root, "srv-"));
	const port = await new Promise((resolve) => {
		const s = createSocketServer().listen(0, "127.0.0.1", () => {
			const p = s.address().port;
			s.close(() => resolve(p));
		});
	});
	const child = spawn(process.execPath, [cli, "--port", String(port)], { env: { ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir, PATH: "/usr/bin:/bin" } });
	open.push(() => child.kill("SIGKILL"));
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	await until(() => out.includes("No phone is paired yet"));
	assert.doesNotMatch(out, /pair=|█/);
	const state = join(dir, ".pi/agent/oppi-remote");
	assert.match(runCli(dir, "status").stdout, new RegExp(`running on http://127.0.0.1:${port} \\(process ${child.pid}\\)`));
	const { url, code } = JSON.parse(runCli(dir, "pair", "--json").stdout);
	assert.ok(url.startsWith(`http://127.0.0.1:${port}/#`), "the port in use, not the default one");
	const paired = await call({ port, origin: `http://127.0.0.1:${port}` }, "POST", "/api/pair", { code, name: "x" });
	assert.equal(paired.status, 200);
	const busy = runCli(dir, "--port", String(port));
	assert.deepEqual([busy.status, /already running/.test(busy.stderr)], [1, true]);
	child.kill("SIGTERM");
	assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 0);
	assert.equal(existsSync(join(state, "hub.json")), false);
});

test("the service file: quoted, checked by systemd, and only written when asked", () => {
	const dir = mkdtempSync(join(root, "unit-"));
	const command = join(dir, "o p%n$i x");
	writeFileSync(command, "#!/bin/sh\n", { mode: 0o755 });
	const unit = serviceUnit({ command, port: 9000, env: { PATH: "/usr/bin:/x/oppi/versions/1/tools:rel", PI_CODING_AGENT_DIR: "/a %h \"b\"", OPPI_PI: "/x/oppi/versions/1/pi", HF_TOKEN: "secret" } });
	assert.match(unit, /Environment="PATH=\/usr\/bin"\n/);
	assert.match(unit, /Environment="PI_CODING_AGENT_DIR=\/a %%h \\"b\\""/);
	assert.match(unit, /"remote" "start" "--port" "9000"\n/);
	assert.match(unit, /KillMode=process/);
	assert.doesNotMatch(unit, /secret|OPPI_PI/);
	assert.throws(() => serviceUnit({ command: "/x\nExecStartPre=/bin/evil" }), /control character/);
	assert.throws(() => serviceUnit({ command: "/a\"b" }), /quote/);
	const plain = join(dir, "oppi-remote.service");
	writeFileSync(plain, serviceUnit({ command, env: { PATH: "/usr/bin" } }));
	const verify = spawnSync("systemd-analyze", ["--user", "verify", plain], { encoding: "utf8", env: { ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir } });
	if (!verify.error) assert.doesNotMatch(verify.stderr, /oppi-remote\.service/, verify.stderr);

	const file = join(dir, ".config/systemd/user/oppi-remote.service");
	assert.match(runCli(dir, "install-service").stdout, /ExecStart=[\s\S]*Nothing was written/);
	assert.equal(existsSync(file), false);
	assert.match(runCli(dir, "install-service", "--yes").stdout, /Written[\s\S]*enable-linger/);
	assert.match(readFileSync(file, "utf8"), /ExecStart="\/.*bin\/oppi" "remote" "start"\n/);
	rmSync(file);
	symlinkSync(join(dir, "victim"), file);
	assert.equal(runCli(dir, "install-service", "--yes").status, 1);
	assert.equal(existsSync(join(dir, "victim")), false);
});

test("QR codes: known-good code words and terminal size", () => {
	// Decoding was checked with jsQR and OpenCV; this pins the result.
	const m = qrMatrix("https://m.ts.net/#pair=ABCDEFGHJKMNPQRS");
	assert.equal(m.length, 29);
	assert.equal(m.flat().reduce((h, v) => (Math.imul(h, 31) + v) | 0, 7), 1205947716);
	assert.equal(qrMatrix("x".repeat(666)).length, 97);
	assert.throws(() => qrMatrix("x".repeat(667)), /too long/);
	const lines = qrLines("https://m.ts.net/", { color: true, quiet: 2 });
	assert.ok(lines.every((l) => l.startsWith("\x1b[38;5;16;48;5;231m") && l.endsWith("\x1b[0m")));
});
