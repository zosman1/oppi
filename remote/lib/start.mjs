// Folders oppi has been used in, and starting it there in a detached tmux session.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readHead, uid } from "./files.mjs";
import { HttpError } from "./ops.mjs";

const app = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** install.sh keeps each version in versions/<id>/app behind a stable launcher; a checkout runs its own bin/oppi. */
export function oppiCommand() {
	const m = /^(.*)\/versions\/[^/]+\/app$/.exec(realpathSync(app));
	return m && existsSync(join(m[1], "oppi")) ? join(m[1], "oppi") : join(realpathSync(app), "bin/oppi");
}

/** A folder that still exists and that no third user controls. */
export function usableFolder(cwd) {
	if (typeof cwd !== "string" || !cwd.startsWith("/") || /\p{Cc}/u.test(cwd)) return false;
	try {
		const st = statSync(cwd);
		return st.isDirectory() && (st.uid === uid || st.uid === 0);
	} catch {
		return false;
	}
}

/** [{path, name, lastUsed}], newest first, from the headers of saved sessions and the running ones. */
export function listFolders(agent, sessions, env = process.env) {
	const found = new Map();
	const add = (cwd, time) => {
		if (typeof cwd === "string" && !(found.get(cwd) >= time)) found.set(cwd, time);
	};
	for (const { info } of sessions.values()) add(info.cwd, Date.now());
	const addDir = (dir, perFolder) => {
		let files;
		try {
			files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().reverse(); // names start with a timestamp
		} catch {
			return;
		}
		let read = 0;
		for (const f of files.slice(0, 500)) {
			try {
				const file = join(dir, f);
				const header = JSON.parse(readHead(file, 16 << 10).split("\n", 1)[0]);
				if (header.type !== "session") continue;
				add(header.cwd, statSync(file).mtimeMs);
				if (perFolder && ++read >= 3) break; // one directory per folder (names can collide, hence a few)
			} catch {} // damaged or unreadable
		}
	};
	const sessionsDir = join(agent, "sessions");
	try {
		for (const d of readdirSync(sessionsDir).slice(0, 2000)) addDir(join(sessionsDir, d), true);
	} catch {}
	if (env.PI_CODING_AGENT_SESSION_DIR?.startsWith("/")) addDir(env.PI_CODING_AGENT_SESSION_DIR, false);
	return [...found]
		.sort((a, b) => b[1] - a[1])
		.filter(([path]) => usableFolder(path))
		.slice(0, 200)
		.map(([path, lastUsed]) => ({ path, name: basename(path) || path, lastUsed: Math.round(lastUsed) }));
}

const run = (file, args, options) =>
	new Promise((resolve, reject) =>
		execFile(file, args, { timeout: 15_000, encoding: "utf8", ...options }, (error, stdout, stderr) =>
			error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
		),
	);

// tmux itself splits commands at an argument that ends in ";".
const tmuxArg = (arg) => arg.replace(/;$/, "\\;");

/**
 * Starts oppi in `cwd` without any shell: tmux executes a command given as two or more arguments directly.
 * The folder is passed as tmux's own working directory, not with -c, which would expand #(command) in its name.
 */
export async function startInTmux({ cwd, command, env = process.env, tmux = "tmux" }) {
	const name = `oppi-${randomBytes(4).toString("hex")}`;
	const childEnv = { ...env, PWD: cwd };
	for (const key of ["INVOCATION_ID", "JOURNAL_STREAM", "NOTIFY_SOCKET", "SYSTEMD_EXEC_PID", "MANAGERPID", "TMUX_PANE"]) delete childEnv[key];
	// A running tmux server has its own, older environment, so what matters is passed explicitly.
	const pass = ["PI_CODING_AGENT_DIR", "XDG_RUNTIME_DIR"].filter((k) => env[k]).map((k) => `${k}=${env[k]}`);
	const args = ["new-session", "-d", "-P", "-F", "#{pane_pid}", "-x", "120", "-y", "40", "-s", name];
	args.push("/usr/bin/env", ...pass.map(tmuxArg), tmuxArg(command));
	let out;
	try {
		out = await run(tmux, args, { cwd, env: childEnv });
	} catch (e) {
		if (e.code === "ENOENT" || e.code === "EACCES") throw new HttpError(501, "tmux is not installed on the computer (for example: sudo apt install tmux)");
		throw new HttpError(500, `tmux could not start oppi: ${String(e.stderr || e.message).trim().split("\n")[0].slice(0, 200)}`);
	}
	const pid = Number(out.trim());
	if (!(pid > 1)) throw new HttpError(500, "tmux did not report the new session");
	return { name, pid };
}

export const processRunning = (pid) => {
	try {
		return readFileSync(`/proc/${pid}/stat`, "utf8").length > 0;
	} catch {
		return false;
	}
};
