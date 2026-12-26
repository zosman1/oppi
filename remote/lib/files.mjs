// Private files: owner-checked, never through a symlink, replaced atomically.
import { randomBytes } from "node:crypto";
import {
	chmodSync, closeSync, constants as C, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
	readSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const uid = process.getuid?.() ?? -1;
const mine = (st) => st.uid === uid;
const octal = (mode) => (mode & 0o777).toString(8);

export function agentDir(env = process.env) {
	const dir = env.PI_CODING_AGENT_DIR;
	if (!dir) return join(homedir(), ".pi", "agent");
	return resolve(dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir);
}

/** Create (if needed) and check a directory only this user can use. Its parent must already be trustworthy. */
export function privateDir(dir) {
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (e) {
		if (e.code !== "EEXIST") throw e;
	}
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`${dir} is not a directory (a symlink is not accepted)`);
	if (!mine(st)) throw new Error(`${dir} belongs to another user`);
	if (st.mode & 0o022) throw new Error(`${dir} is writable by others (mode ${octal(st.mode)}); check its contents, then: chmod 700 '${dir}'`);
	if (st.mode & 0o077) chmodSync(dir, 0o700);
	return dir;
}

export function stateDir(agent) {
	mkdirSync(agent, { recursive: true, mode: 0o700 });
	return privateDir(join(agent, "oppi-remote"));
}

/** Why an existing directory cannot be trusted, or undefined. Used for directories others create. */
export function dirProblem(dir) {
	let st;
	try {
		st = lstatSync(dir);
	} catch (e) {
		return e.code === "ENOENT" ? "missing" : e.message;
	}
	if (!st.isDirectory()) return `${dir} is not a directory`;
	if (!mine(st)) return `${dir} belongs to another user`;
	if (st.mode & 0o077) return `${dir} is open to other users (mode ${octal(st.mode)})`;
	// Whoever can write the parent could swap the directory, unless it is sticky like /tmp.
	const parent = lstatSync(join(dir, ".."));
	if ((!mine(parent) && parent.uid !== 0) || (parent.mode & 0o022 && !(parent.mode & 0o1000))) return `the parent of ${dir} is writable by others`;
}

/** Text of a file this user owns; undefined if missing; throws if it is a link, a pipe, someone else's or too open. */
export function readPrivate(file, { max = 1 << 20, forbid = 0o077 } = {}) {
	let fd;
	try {
		fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
	} catch (e) {
		if (e.code === "ENOENT") return undefined;
		if (e.code === "ELOOP") throw new Error(`${file} is a symlink; refusing to use it`);
		throw e;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error(`${file} is not a regular file`);
		if (!mine(st)) throw new Error(`${file} belongs to another user`);
		if (st.mode & forbid) throw new Error(`${file} is open to other users (mode ${octal(st.mode)}); check it, then: chmod 600 '${file}'`);
		if (st.size > max) throw new Error(`${file} is too large`);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

export function readPrivateJson(file, options) {
	const text = readPrivate(file, options);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${file} is not valid JSON`);
	}
}

/** First bytes of a regular file, for session headers. */
export function readHead(file, bytes) {
	const fd = openSync(file, C.O_RDONLY | C.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) return "";
		const buf = Buffer.alloc(bytes);
		return buf.toString("utf8", 0, readSync(fd, buf, 0, bytes, 0));
	} finally {
		closeSync(fd);
	}
}

/** Replaces the name itself, so a planted symlink is removed rather than followed. */
export function writePrivate(file, data) {
	const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	const fd = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
	try {
		try {
			writeFileSync(fd, typeof data === "string" ? data : `${JSON.stringify(data, null, "\t")}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, file);
	} catch (e) {
		unlinkQuiet(tmp);
		throw e;
	}
}

export function unlinkQuiet(file) {
	try {
		unlinkSync(file);
		return true;
	} catch {
		return false;
	}
}

/** Append one line; the file is rotated to .1 when it passes `max`. */
export function appendPrivate(file, line, max) {
	const fd = openSync(file, C.O_WRONLY | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
	let size;
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || !mine(st) || st.nlink !== 1) throw new Error(`${file} is not a private file`);
		if (st.mode & 0o077) fchmodSync(fd, 0o600);
		writeSync(fd, `${line}\n`);
		size = st.size;
	} finally {
		closeSync(fd);
	}
	if (size > max) renameSync(file, `${file}.1`);
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const running = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
};

/** Run fn while holding file.lock, so a change made by the CLI is never lost to one made by the hub. */
export function withLock(file, fn) {
	const lock = `${file}.lock`;
	const token = `${process.pid} ${randomBytes(8).toString("hex")}`;
	const own = `${lock}.${randomBytes(6).toString("hex")}`;
	writeFileSync(own, token, { mode: 0o600, flag: "wx" });
	try {
		for (let waited = 0; ; waited += 20) {
			try {
				linkSync(own, lock); // atomic, and the lock is never seen without its content
				break;
			} catch (e) {
				if (e.code !== "EEXIST") throw e;
			}
			const held = readPrivate(lock);
			if (held !== undefined && !running(Number(held.split(" ")[0]))) {
				// Its owner died. Move it aside, and put it back if someone else had already replaced it.
				const aside = `${own}.old`;
				try {
					renameSync(lock, aside);
					if (readPrivate(aside) !== held) linkSync(aside, lock);
				} catch {}
				unlinkQuiet(aside);
				continue;
			}
			if (waited > 5000) throw new Error(`${file} is locked by process ${held?.split(" ")[0]}; try again`);
			sleep(20);
		}
		try {
			return fn();
		} finally {
			if (readPrivate(lock) === token) unlinkQuiet(lock);
		}
	} finally {
		unlinkQuiet(own);
	}
}
