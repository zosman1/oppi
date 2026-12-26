// Files sent from a phone: <agentDir>/oppi-remote/uploads/<sid>/<random>.<ext>, 0600, deleted after 7 days.
import { randomBytes } from "node:crypto";
import { closeSync, constants as C, lstatSync, openSync, readdirSync, renameSync, rmdirSync, write } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { privateDir, uid, unlinkQuiet } from "./files.mjs";
import { HttpError } from "./ops.mjs";
import { cleanText } from "./state.mjs";

export const UPLOAD_MAX = 20 << 20;
const TOTAL_MAX = 1 << 30;
const KEEP_MS = 7 * 86_400_000;
const NAME = /^[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/;
const PART = /^[0-9a-f]{32}\.part-upload$/;
const writeChunk = promisify(write);

const root = (state) => join(state, "uploads");

/** The client's name is only shown back and used for a plain extension. */
export function safeName(header) {
	let name = typeof header === "string" ? header.slice(0, 2000) : "";
	try {
		name = decodeURIComponent(name);
	} catch {}
	name = cleanText(name.split(/[/\\]/).at(-1), 120);
	const ext = /[^.](\.[a-z0-9]{1,8})$/i.exec(name)?.[1].toLowerCase() ?? "";
	return { name: name.replace(/^\.+$/, "") || "upload", ext };
}

/** True if path is exactly a finished upload of this session. */
export function isUpload(state, sid, path) {
	if (dirname(path) !== join(root(state), sid) || !NAME.test(basename(path)) || path !== join(dirname(path), basename(path))) return false;
	try {
		const st = lstatSync(path);
		return st.isFile() && st.uid === uid;
	} catch {
		return false;
	}
}

function* uploadFiles(state) {
	let sids = [];
	try {
		sids = readdirSync(root(state));
	} catch {}
	for (const sid of sids) {
		const dir = join(root(state), sid);
		if (!/^[0-9a-f]{32}$/.test(sid) || !lstatSync(dir).isDirectory()) continue;
		for (const name of readdirSync(dir)) {
			if (!NAME.test(name) && !PART.test(name)) continue;
			const file = join(dir, name);
			const st = lstatSync(file);
			if (st.isFile()) yield { dir, file, st, part: PART.test(name) };
		}
	}
}

export function cleanUploads(state, now = Date.now()) {
	const dirs = new Set();
	for (const { dir, file, st, part } of uploadFiles(state)) {
		if (now - st.mtimeMs > (part ? 3_600_000 : KEEP_MS)) {
			unlinkQuiet(file);
			dirs.add(dir);
		}
	}
	for (const dir of dirs) {
		try {
			rmdirSync(dir);
		} catch {} // not empty
	}
}

/** Streams `chunks` to disk; nothing is left behind if it fails or grows past the limit. */
export async function saveUpload(state, sid, header, chunks, { max = UPLOAD_MAX, totalMax = TOTAL_MAX, recheck } = {}) {
	let used = 0;
	for (const { st } of uploadFiles(state)) used += st.size;
	if (used + max > totalMax) throw new HttpError(507, "the upload folder is full; old uploads are deleted after 7 days");
	const dir = privateDir(join(privateDir(root(state)), sid));
	const { name, ext } = safeName(header);
	const id = randomBytes(16).toString("hex");
	const part = join(dir, `${id}.part-upload`);
	const path = join(dir, id + ext);
	const fd = openSync(part, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
	try {
		let size = 0;
		try {
			for await (const chunk of chunks) {
				size += chunk.length;
				if (size > max) throw new HttpError(413, `uploads are limited to ${max >> 20} MB`);
				for (let at = 0; at < chunk.length; ) at += (await writeChunk(fd, chunk, at)).bytesWritten;
			}
		} finally {
			closeSync(fd);
		}
		if (!size) throw new HttpError(400, "the file is empty");
		recheck?.();
		renameSync(part, path);
		return { path, name, size };
	} catch (e) {
		unlinkQuiet(part);
		throw e;
	}
}
