// What the hub and the command line share on disk: config, paired devices, the pairing code, the audit log.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { appendPrivate, readPrivateJson, unlinkQuiet, withLock, writePrivate } from "./files.mjs";

export const DEFAULT_PORT = 8787;
export const PAIR_TTL_MS = 5 * 60_000;
const MAX_DEVICES = 50;
const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ0123456789".replace(/[01]/g, ""); // no look-alikes: 30 symbols
const CODE_LENGTH = 16; // 78 bits
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const sha256 = (text) => createHash("sha256").update(text).digest();
const sameHash = (hex, digest) => /^[0-9a-f]{64}$/.test(hex) && timingSafeEqual(Buffer.from(hex, "hex"), digest);

/** One printable line: no control, format or bidi characters, which could fake terminal or page output. */
export function cleanText(value, max) {
	if (typeof value !== "string") return "";
	return [...value.slice(0, max * 4).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("");
}

// --- config.json (also read by the bridge) ---

/** A DNS name, optionally with a port, in the form a browser sends it. */
export function parseHostName(text) {
	const m = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::([1-9]\d{0,4}))?$/.exec(String(text).toLowerCase());
	if (!m || m[1].length > 253 || Number(m[2] ?? 1) > 65535) return undefined;
	if (/^(0x[0-9a-f]*|\d+)$/.test(m[1].split(".").at(-1)) || m[1] === "localhost") return undefined; // an IP address
	return m[2] && m[2] !== "443" ? `${m[1]}:${m[2]}` : m[1];
}

export function readConfig(state) {
	const raw = readPrivateJson(join(state, "config.json"), { forbid: 0o022 }) ?? {};
	if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${join(state, "config.json")} is not a JSON object`);
	const port = Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : DEFAULT_PORT;
	const hosts = (Array.isArray(raw.hosts) ? raw.hosts : []).map(parseHostName).filter(Boolean);
	return { enabled: raw.enabled === true, port, hosts };
}

export function updateConfig(state, change) {
	const file = join(state, "config.json");
	return withLock(file, () => {
		readConfig(state); // refuses to replace a damaged file
		const raw = readPrivateJson(file, { forbid: 0o022 }) ?? {};
		change(raw);
		writePrivate(file, raw);
	});
}

// --- devices.json: only hashes of tokens ---

const devicesFile = (state) => join(state, "devices.json");
export function readDevices(state) {
	const raw = readPrivateJson(devicesFile(state));
	if (raw === undefined) return [];
	if (!Array.isArray(raw?.devices)) throw new Error(`${devicesFile(state)} is damaged`);
	return raw.devices.filter((d) => /^[0-9a-f]{8}$/.test(d?.id) && /^[0-9a-f]{64}$/.test(d.hash));
}

export function addDevice(state, name) {
	return withLock(devicesFile(state), () => {
		const devices = readDevices(state);
		if (devices.length >= MAX_DEVICES) throw new Error("too many paired devices; revoke some first");
		const token = randomBytes(32).toString("base64url");
		const device = { id: randomBytes(4).toString("hex"), name: cleanText(name, 40) || "Unnamed device", createdAt: Date.now() };
		writePrivate(devicesFile(state), { v: 1, devices: [...devices, { ...device, hash: sha256(token).toString("hex") }] });
		return { token, device };
	});
}

/** Returns the devices that were removed. "--all" also repairs a damaged file. */
export function revokeDevices(state, id) {
	return withLock(devicesFile(state), () => {
		let devices = [];
		try {
			devices = readDevices(state);
		} catch (e) {
			if (id !== "--all") throw e;
		}
		const gone = devices.filter((d) => id === "--all" || d.id === id);
		if (gone.length || id === "--all") writePrivate(devicesFile(state), { v: 1, devices: devices.filter((d) => !gone.includes(d)) });
		if (id === "--all") unlinkQuiet(join(state, "pairing.json"));
		return gone;
	});
}

/** The device a token belongs to. Compares with every device, so timing says nothing about which. */
export function findDevice(devices, token) {
	if (!TOKEN.test(token)) return undefined;
	const digest = sha256(token);
	let found;
	for (const d of devices) if (sameHash(d.hash, digest)) found = d;
	return found;
}

// --- pairing.json: hash of the newest code ---

const normalCode = (code) => code.toUpperCase().replace(/[\s-]/g, "");

export function createPairingCode(state) {
	let code = "";
	for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
	const expiresAt = Date.now() + PAIR_TTL_MS;
	const file = join(state, "pairing.json");
	withLock(file, () => writePrivate(file, { v: 1, hash: sha256(code).toString("hex"), expiresAt }));
	return { code, expiresAt };
}

/** True once per code. */
export function redeemPairingCode(state, code) {
	const file = join(state, "pairing.json");
	return withLock(file, () => {
		const saved = readPrivateJson(file);
		if (!saved) return false;
		const now = Date.now();
		if (!(saved.expiresAt > now && saved.expiresAt <= now + PAIR_TTL_MS)) {
			unlinkQuiet(file);
			return false;
		}
		if (!sameHash(String(saved.hash), sha256(normalCode(code)))) return false;
		if (!unlinkQuiet(file)) throw new Error("cannot retire the pairing code");
		return true;
	});
}

// --- audit log ---

/** Time, device, operation, session. Never message text, tokens or codes. */
export function audit(state, { device = "-", op, sid }, max = 1 << 20) {
	try {
		appendPrivate(join(state, "audit.log"), JSON.stringify({ time: new Date().toISOString(), device, op, sid }), max);
	} catch (e) {
		console.error(`oppi remote: cannot write the audit log: ${e.message}`);
	}
}

export const machineName = () => cleanText(hostname(), 60);
