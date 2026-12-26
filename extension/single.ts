/**
 * oppi: one conversation, one terminal.
 *
 * Two oppi processes on the same session file (one started from the phone, then `oppi --continue` here)
 * both append to it. Each continues from what it knows, so the file ends up with two branches and the
 * next --continue shows only one of them: messages seem to be gone.
 *
 * So each session in the terminal UI says which file it has open, and one that finds its file taken asks
 * before anything is sent: go on in a copy, start a new conversation, or leave it to the other one.
 * Print, JSON and RPC runs neither ask nor register.
 *
 *   /branch       go on in a copy of this conversation
 *   /branch new   start a new one
 *
 * Kept in <agent dir>/oppi-open/<hash of the session file>-<pid> (0700 directory, 0600 files). An entry
 * counts only while the process that wrote it runs, so a crash leaves nothing to clean up by hand.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

interface Entry {
	pid: number;
	/** Start time of the process, so that a reused pid is not taken for it. */
	start: string;
	/** When it opened the session, on the clock all processes share: the first one keeps it. */
	since: string;
	/** tmux socket and pane, to say how to get there. */
	socket?: string;
	pane?: string;
}

export interface Holder extends Entry {
	/** The command that shows the other terminal, if it is in tmux. */
	attach?: string;
}

const COPY = "Continue in a copy of it";
const NEW = "Start a new conversation";
const QUIT = "Quit here, and use the other one";

const folder = () => join(getAgentDir(), "oppi-open");
const keyOf = (file: string) => createHash("sha256").update(resolve(file)).digest("hex").slice(0, 32);

function startOf(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

function running(entry: Entry): boolean {
	if (startOf(process.pid) !== undefined) return startOf(entry.pid) === entry.start;
	try {
		process.kill(entry.pid, 0); // no /proc, as on macOS
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function read(path: string): Entry | undefined {
	try {
		const entry = JSON.parse(readFileSync(path, "utf8"));
		const text = (v: unknown) => (typeof v === "string" ? v : undefined);
		if (!Number.isInteger(entry?.pid) || !/^\d+$/.test(entry.since)) return undefined;
		return { pid: entry.pid, start: text(entry.start) ?? "", since: entry.since, socket: text(entry.socket), pane: text(entry.pane) };
	} catch {
		return undefined;
	}
}

/** Register this process for the session file. If another one had it first, returns that one and registers nothing. */
export function claim(file: string, env: NodeJS.ProcessEnv = process.env, dir = folder()): Entry | undefined {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const prefix = `${keyOf(file)}-`;
	const path = join(dir, prefix + process.pid);
	const start = startOf(process.pid) ?? "";
	const before = read(path);
	const mine: Entry = { pid: process.pid, start, since: before?.start === start ? before.since : String(process.hrtime.bigint()) };
	if (env.TMUX && env.TMUX_PANE) Object.assign(mine, { socket: env.TMUX.replace(/,\d+,\d+$/, ""), pane: env.TMUX_PANE });
	writeFileSync(`${path}.tmp`, JSON.stringify(mine), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
	// Registering first and looking second: of two that start together, exactly one sees the other as earlier.
	let first: Entry | undefined;
	for (const name of readdirSync(dir)) {
		const match = /^[0-9a-f]{32}-(\d+)$/.exec(name);
		if (!match || Number(match[1]) === process.pid) continue;
		const other = read(join(dir, name));
		if (other && other.pid === Number(match[1]) && running(other)) {
			if (!name.startsWith(prefix)) continue;
			const earlier = BigInt(other.since) - BigInt(mine.since) || BigInt(other.pid - mine.pid);
			if (earlier < 0n && (!first || BigInt(other.since) < BigInt(first.since))) first = other;
		} else if (other || startOf(Number(match[1])) === undefined) {
			try {
				unlinkSync(join(dir, name));
			} catch {}
		}
	}
	if (first) release(file, dir);
	return first;
}

export function release(file: string, dir = folder()): void {
	try {
		unlinkSync(join(dir, `${keyOf(file)}-${process.pid}`));
	} catch {}
}

const quoted = (text: string) => (/^[\w./:@%+=-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/** How to get to the other terminal. tmux session names can change, so ask tmux now. */
function locate(entry: Entry): Promise<Holder> {
	const { socket, pane } = entry;
	if (!socket || !pane || !/^%\d+$/.test(pane)) return Promise.resolve(entry);
	return new Promise((done) =>
		execFile("tmux", ["-S", socket, "display-message", "-p", "-t", pane, "#{session_name}"], { timeout: 2000 }, (error, out) => {
			const name = String(out).trim();
			if (error || !name || /\p{Cc}/u.test(name)) return done(entry);
			const server = basename(socket) === "default" ? "" : `-S ${quoted(socket)} `;
			done({ ...entry, attach: `tmux ${server}attach -t ${quoted(name)}` });
		}),
	);
}

export default function single(pi: ExtensionAPI) {
	(globalThis as any)[Symbol.for("oppi.single")] = true;
	let file: string | undefined;
	let taken: Holder | undefined;
	let asking: Promise<void> | undefined;

	async function branch(args: string, ctx: ExtensionCommandContext) {
		await ctx.waitForIdle();
		const draft = ctx.ui.getEditorText();
		const withSession = async (next: ExtensionContext) => {
			if (draft) next.ui.setEditorText(draft);
		};
		// The other oppi has closed. What it wrote since this one opened the file must be read before going on.
		if (args.trim() === "reopen" && file) {
			await ctx.switchSession(file, { withSession });
			return;
		}
		const leaf = args.trim() === "new" ? undefined : ctx.sessionManager.getLeafId();
		if (leaf) await ctx.fork(leaf, { position: "at", withSession });
		else await ctx.newSession({ withSession });
	}

	/** One question at a time; Esc leaves it open, and the next message asks again. */
	function ask(ctx: ExtensionContext): Promise<void> {
		return (asking ??= (async () => {
			const other = taken as Holder;
			const where = other.attach ? `process ${other.pid}, in tmux` : `process ${other.pid}, in another terminal`;
			const title = [
				`This conversation is already open in another oppi (${where}).`,
				"Writing to it from two places would hide messages, so nothing is sent from here yet.",
				...(other.attach ? [`To go to the other one: ${other.attach}`] : []),
			].join("\n");
			const answer = await ctx.ui.select(title, [COPY, NEW, QUIT]);
			// Only a command may replace the session.
			if (answer === COPY || answer === NEW) pi.sendUserMessage(answer === COPY ? "/branch" : "/branch new", { expandPromptTemplates: true });
			else if (answer === QUIT) {
				if (other.attach) process.once("exit", () => process.stdout.write(`\nThe other oppi: ${other.attach}\n`));
				ctx.shutdown();
			}
		})().finally(() => (asking = undefined)));
	}

	/** Is the session still taken? The other one may have quit in the meantime. */
	async function check(ctx: ExtensionContext): Promise<boolean> {
		file = ctx.sessionManager.getSessionFile();
		if (!file) return false;
		let other: Entry | undefined;
		try {
			other = claim(file);
		} catch {
			return false; // a full disk or odd permissions must not keep anyone from working
		}
		taken = other && (await locate(other));
		return !!taken;
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		pi.registerCommand("branch", { description: "Continue in a copy of this conversation", handler: branch });
		// not awaited: the terminal is drawn, and the other extensions start, before anyone can answer
		if (await check(ctx)) setTimeout(() => ask(ctx).catch(() => {}), 0);
	});

	pi.on("input", async (event, ctx) => {
		if (ctx.mode !== "tui" || !taken) return;
		const still = await check(ctx);
		if (event.source === "interactive" && !ctx.ui.getEditorText()) ctx.ui.setEditorText(event.text);
		else ctx.ui.notify("Not sent: this conversation was open in another oppi.", "warning");
		if (still) void ask(ctx).catch(() => {});
		else {
			ctx.ui.notify("The other oppi has closed. This conversation was read again; press Enter to send your message.", "info");
			setTimeout(() => pi.sendUserMessage("/branch reopen", { expandPromptTemplates: true }), 0);
		}
		return { action: "handled" as const };
	});

	pi.on("session_before_compact", async (_event, ctx) => {
		if (ctx.mode === "tui" && taken) return { cancel: true };
	});

	pi.on("session_shutdown", (event) => {
		// /reload goes on with the same session: keep the place in the queue
		if (file && !taken && event.reason !== "reload") release(file);
	});
}
