#!/usr/bin/env node
// `oppi remote ...`: runs the hub and manages who may use it.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { bridgeDirs, scanSessions } from "./lib/bridge.mjs";
import { agentDir, readPrivateJson, stateDir, writePrivate } from "./lib/files.mjs";
import { qrLines } from "./lib/qr.mjs";
import { oppiCommand } from "./lib/start.mjs";
import { audit, cleanText, createPairingCode, parseHostName, readConfig, readDevices, revokeDevices, updateConfig } from "./lib/state.mjs";

const HELP = `Follow and steer your oppi sessions from your phone.

  oppi remote [start] [--port N]   run the server (on 127.0.0.1 only)
  oppi remote pair                 show a code to connect a phone (5 minutes, one use)
  oppi remote enable | disable     share every interactive session, or only those where you run /remote
  oppi remote devices              paired phones
  oppi remote revoke ID | --all    remove a phone, at once
  oppi remote allow-host NAME      name the server is reached under (--remove to undo)
  oppi remote status               what is running and shared
  oppi remote install-service      run the server in the background (systemd --user)

A paired phone can do anything you can do in a terminal. Never expose the server to the internet
(no Tailscale Funnel, no port forwarding on a router).`;

class Stop extends Error {}
const fail = (message) => {
	throw new Stop(message);
};

function parse(argv) {
	const [name, ...rest] = argv[0] && !argv[0].startsWith("-") ? argv : ["start", ...argv];
	const flags = new Map();
	const words = [];
	for (let i = 0; i < rest.length; i++) {
		if (!rest[i].startsWith("-")) words.push(rest[i]);
		else if (rest[i] === "--port") flags.set("--port", rest[++i]);
		else flags.set(rest[i], true);
	}
	return { name, flags, words };
}
function expect({ name, flags, words }, count, ...known) {
	for (const f of flags.keys()) {
		if (/^--(host|bind|listen|address)\b/.test(f)) fail("The server only ever listens on 127.0.0.1. Reach it with tailscale serve or ssh -L.");
		if (!known.includes(f)) fail(`Unknown option ${f}. See: oppi remote help`);
	}
	if (words.length > count) fail(`oppi remote ${name}: unexpected "${words[count]}"`);
}

const portNumber = (text) => (/^[1-9]\d{0,4}$/.test(text) && text <= 65535 ? Number(text) : fail("--port needs a number from 1 to 65535"));
const isTty = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);
async function ask(question, byDefault) {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (await rl.question(`${question} ${byDefault ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
		return answer ? answer === "y" || answer === "yes" : byDefault;
	} catch {
		return false;
	} finally {
		rl.close();
	}
}

/** This computer's name in the tailnet, or undefined. */
function tailscaleName() {
	return new Promise((done) =>
		execFile("tailscale", ["status", "--json"], { timeout: 3000, maxBuffer: 16 << 20 }, (error, stdout) => {
			try {
				done(error ? undefined : parseHostName(JSON.parse(stdout).Self.DNSName.replace(/\.$/, "")));
			} catch {
				done(undefined);
			}
		}),
	);
}

/** The running hub, or undefined. */
function hub(state) {
	try {
		const h = readPrivateJson(join(state, "hub.json"));
		if (Number.isInteger(h?.pid) && h.pid > 1 && Number.isInteger(h.port) && (process.kill(h.pid, 0), true)) return h;
	} catch {}
	return undefined;
}

/** Offers the tailnet name when it is not allowed yet. */
async function offerHost(state) {
	const name = await tailscaleName();
	if (!name || readConfig(state).hosts.some((h) => h.split(":")[0] === name)) return;
	if (isTty() && (await ask(`Allow your phone to reach this computer as https://${name} (your private Tailscale network)?`, true))) {
		updateConfig(state, (c) => (c.hosts = [...(Array.isArray(c.hosts) ? c.hosts : []), name]));
	} else console.log(`To use Tailscale, first run: oppi remote allow-host ${name}`);
}

function userName() {
	try {
		return userInfo().username;
	} catch {
		return process.env.USER || "you"; // no passwd entry, as in some containers
	}
}
function howToConnect(port, hosts) {
	const lines = [];
	if (hosts.length) {
		for (const h of hosts) lines.push(`  https://${h}/`);
		const own = hosts.find((h) => h.endsWith(".ts.net"));
		if (own) lines.push(`  needs, once: tailscale serve --bg --https=${own.split(":")[1] ?? 443} http://127.0.0.1:${port}`);
	} else {
		lines.push("  With Tailscale on this computer and the phone: oppi remote allow-host <this computer>.<tailnet>.ts.net,");
		lines.push(`  then: tailscale serve --bg http://127.0.0.1:${port}`);
	}
	lines.push(`  Or from another computer: ssh -N -L ${port}:127.0.0.1:${port} ${userName()}@${hostname()}`, `  and open http://127.0.0.1:${port}/ there.`);
	return lines.join("\n");
}

function showPairing(state, port, { json = false } = {}) {
	const { hosts } = readConfig(state);
	const { code, expiresAt } = createPairingCode(state);
	const base = hosts.length ? `https://${hosts[0]}/` : `http://127.0.0.1:${port}/`; // not "localhost", which can also mean ::1
	const url = `${base}#pair=${code}`;
	if (json) return console.log(JSON.stringify({ url, code, expiresAt, running: Boolean(hub(state)) }));
	const color = process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== "0" : Boolean(process.stdout.isTTY);
	console.log(`\n${qrLines(url, { color, quiet: 2 }).join("\n")}\n`);
	console.log(`Scan this with the phone's camera, or open\n  ${url}`);
	console.log(`Code: ${code.match(/.{4}/g).join("-")}   (one use, expires in 5 minutes; a newer code replaces it)`);
	console.log("Only show it to your own devices: a paired device can do anything you can do in a terminal.");
	if (!hosts.length) console.log(`\nThis address only works on this computer or through ssh. For a phone:\n${howToConnect(port, hosts)}`);
}

async function start(state, { flags }) {
	const port = flags.has("--port") ? portNumber(flags.get("--port")) : readConfig(state).port;
	const { createHub } = await import("./hub.mjs");
	const server = createHub();
	try {
		await server.listen(port);
	} catch (e) {
		if (e.code !== "EADDRINUSE") throw e;
		const other = hub(state);
		if (other?.port === port) fail(`oppi remote is already running (process ${other.pid}, port ${port}). To connect a phone: oppi remote pair`);
		fail(`Port ${port} is used by another program. Do not pair a phone with it. Use another port: oppi remote --port ${port + 1}`);
	}
	let closing = false;
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, async () => {
			if (closing) process.exit(1);
			closing = true;
			await server.close();
			process.exit(0);
		});
	}
	console.log(`oppi remote is running on http://127.0.0.1:${port}`);
	if (isTty()) await offerHost(state); // never in a service, whose output goes to a log
	const config = readConfig(state);
	console.log(`\nTo reach it:\n${howToConnect(port, config.hosts)}\n`);
	console.log(config.enabled ? "Every interactive oppi session is shared." : "Shared: sessions where you run /remote. To share all of them: oppi remote enable");
	if (readDevices(state).length) console.log("To connect another phone: oppi remote pair");
	else if (isTty()) showPairing(state, port);
	else console.log("No phone is paired yet: oppi remote pair");
	if (isTty()) console.log("\nCtrl+C stops it. To keep it running: oppi remote install-service");
}

async function pair(state, args) {
	const running = hub(state);
	const json = args.flags.has("--json");
	if (!json && isTty()) await offerHost(state);
	showPairing(state, running?.port ?? readConfig(state).port, { json });
	if (!running && !json) console.log("\nThe server is not running. Start it in another terminal: oppi remote");
}

function devices(state, { flags }) {
	const list = readDevices(state);
	let seen = {};
	try {
		seen = readPrivateJson(join(state, "seen.json")) ?? {};
	} catch {}
	const time = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleString() : "never");
	if (flags.has("--json")) return console.log(JSON.stringify(list.map(({ id, name, createdAt }) => ({ id, name, createdAt, lastSeen: seen[id] ?? null }))));
	if (!list.length) return console.log("No phone is paired. To connect one: oppi remote pair");
	for (const d of list) console.log(`${d.id}  ${cleanText(d.name, 40)}  paired ${time(d.createdAt)}, last used ${time(seen[d.id])}`);
	console.log("\nTo remove one: oppi remote revoke ID");
}

function revoke(state, { flags, words }) {
	const id = flags.has("--all") ? "--all" : words[0];
	if (!id || (flags.has("--all") && words.length)) fail("Say which: oppi remote revoke ID, or --all. IDs are listed by: oppi remote devices");
	const gone = revokeDevices(state, id);
	if (!gone.length && id !== "--all") fail(`No paired device has the ID "${cleanText(id, 40)}". See: oppi remote devices`);
	for (const d of gone) audit(state, { device: d.id, op: "revoke" });
	console.log(gone.length ? `Removed: ${gone.map((d) => `${cleanText(d.name, 40)} (${d.id})`).join(", ")}` : "No device was paired.");
	console.log("Sessions it started or changed keep running.");
}

function allowHost(state, { flags, words }) {
	const name = parseHostName(words[0] ?? "");
	if (!name) fail("Give a DNS name as the phone will open it, for example: oppi remote allow-host laptop.tail1234.ts.net");
	const remove = flags.has("--remove");
	updateConfig(state, (c) => {
		const others = readConfig(state).hosts.filter((h) => h !== name);
		c.hosts = remove ? others : [...others, name];
	});
	const { hosts, port } = readConfig(state);
	console.log(remove ? `${name} is no longer accepted.` : `Accepted: https://${name}/`);
	if (!remove) console.log(`\nTo reach it:\n${howToConnect(hub(state)?.port ?? port, hosts)}`);
}

function setEnabled(state, enabled) {
	updateConfig(state, (c) => (c.enabled = enabled));
	console.log(enabled
		? "Every new interactive oppi session is now shared with your paired phones. Sessions already open: run /remote in them."
		: "New sessions are no longer shared unless you run /remote in them. Sessions already shared stay so until they end or you run /remote off.");
	if (!enabled && hub(state)) console.log("The server is still running; paired phones can use what is shared. To cut them off: oppi remote revoke --all");
}

function status(state) {
	const running = hub(state);
	const { hosts, port, enabled } = readConfig(state);
	console.log(running ? `Server: running on http://127.0.0.1:${running.port} (process ${running.pid})` : "Server: not running. Start it with: oppi remote");
	console.log(`Shared: ${enabled ? "every interactive session" : "sessions where you run /remote"}`);
	console.log(`Paired phones: ${readDevices(state).length}`);
	const { sessions, problems } = scanSessions(bridgeDirs());
	console.log(`Sessions: ${sessions.size}`);
	for (const { info } of sessions.values()) console.log(`  ${info.state.padEnd(8)} ${info.name ?? info.title ?? ""}  ${info.cwd ?? ""}`);
	for (const p of problems) console.log(`Problem: ${p}`);
	console.log(`\nTo reach it:\n${howToConnect(running?.port ?? port, hosts)}`);
}

// --- systemd ---

const quoted = (text) => `"${text.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;

/** $ needs no escape here: systemd leaves it alone in the program path, and no other argument has one. Throws on a value a unit file cannot hold. Exported for the tests. */
export function serviceUnit({ command = oppiCommand(), port, env = process.env } = {}) {
	const keep = { PATH: env.PATH };
	for (const name of ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "TMUX_TMPDIR", "OPPI_PI"]) if (env[name]) keep[name] = env[name];
	if (/\/versions\/[^/]+\/pi$/.test(keep.OPPI_PI)) delete keep.OPPI_PI; // set by the launcher, for one version
	keep.PATH = keep.PATH?.split(":").filter((p) => p.startsWith("/") && !p.includes("/oppi/versions/")).join(":") || "/usr/local/bin:/usr/bin:/bin";
	const args = [command, "remote", "start", ...(port ? ["--port", String(port)] : [])];
	if ([...args, ...Object.values(keep)].some((v) => /[\p{Cc}]/u.test(v))) fail("A path contains a control character, which a service file cannot hold.");
	if (/["'\\]/.test(command)) fail(`systemd cannot run a program whose path contains a quote or a backslash: ${command}`);
	return `[Unit]
Description=oppi remote (phone access to oppi sessions, 127.0.0.1 only)
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
${Object.entries(keep).map(([k, v]) => `Environment=${quoted(`${k}=${v}`)}`).join("\n")}
ExecStart=${args.map(quoted).join(" ")}
Restart=on-failure
RestartSec=5
# Sessions started from the phone live in tmux and must outlast a restart of the server.
KillMode=process

[Install]
WantedBy=default.target
`;
}

async function installService(state, { flags }) {
	readConfig(state); // a damaged one would make the service fail
	const unit = serviceUnit({ port: flags.has("--port") ? portNumber(flags.get("--port")) : undefined });
	const dir = join(process.env.XDG_CONFIG_HOME?.startsWith("/") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config"), "systemd/user");
	const file = join(dir, "oppi-remote.service");
	let existing;
	try {
		if (!lstatSync(file).isFile()) fail(`${file} exists and is not a regular file; nothing was changed.`);
		existing = readFileSync(file, "utf8");
	} catch (e) {
		if (e.code !== "ENOENT") throw e;
	}
	console.log(`${file}:\n\n${unit}`);
	const next = "Then:\n  systemctl --user daemon-reload\n  systemctl --user enable --now oppi-remote\n  loginctl enable-linger   # keeps it running after you log out\nAfter updating oppi: systemctl --user restart oppi-remote";
	if (existing === unit) return console.log(`This file is already in place. ${next}`);
	if (existing !== undefined) console.log("A different file with this name exists and would be replaced.");
	const yes = flags.has("--yes") || (isTty() && (await ask("Write this file?", false)));
	if (!yes) return console.log("Nothing was written.");
	mkdirSync(dir, { recursive: true });
	writePrivate(file, unit);
	console.log(`Written. ${next}`);
}

// --- entry ---

const COMMANDS = {
	start: [start, 0, "--port"],
	pair: [pair, 0, "--json"],
	enable: [(s) => setEnabled(s, true), 0],
	disable: [(s) => setEnabled(s, false), 0],
	devices: [devices, 0, "--json"],
	revoke: [revoke, 1, "--all"],
	"allow-host": [allowHost, 1, "--remove"],
	status: [status, 0],
	"install-service": [installService, 0, "--yes", "--port"],
};

export async function main(argv = process.argv.slice(2)) {
	if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) return console.log(HELP);
	try {
		if (process.platform !== "linux" && process.platform !== "darwin") fail("oppi remote needs Linux (or macOS).");
		const args = parse(argv);
		if (!Object.hasOwn(COMMANDS, args.name)) fail(`Unknown command "${cleanText(args.name, 40)}".\n\n${HELP}`);
		const [run, count, ...known] = COMMANDS[args.name];
		expect(args, count, ...known);
		await run(stateDir(agentDir()), args);
	} catch (e) {
		console.error(`oppi remote: ${e.message}`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) await main();
