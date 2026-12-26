/**
 * oppi push: opt-in phone alerts when a session finishes, fails or waits for you, through ntfy
 * (https://ntfy.sh or your own server) or a generic webhook. TUI only; nothing is sent until
 * `/push setup` has written the config. OPPI_PUSH=0 turns it off.
 *
 *   /push          status, including why the last alert failed
 *   /push setup    choose a server and generate a random topic
 *   /push test     send a test alert now
 *   /push off      stop sending (`/push setup` can turn the same topic back on)
 *
 * An alert holds the event, the hostname and a short session id (`pi --session <id>` accepts it), and
 * never prompts, dialog titles, commands, paths or error text: ntfy topics are readable by anyone who
 * knows their name.
 *
 * Config is oppi-push.json in Pi's agent directory, never a project file. Optional keys to add by hand:
 *   token           bearer token for a protected topic or webhook
 *   click           http(s) URL that a tap opens, such as your own remote terminal page
 *   includeProject  true adds the name of the working directory
 *   waitSeconds     how long a question stays unanswered before the alert (default 30)
 *   minRunSeconds   shorter runs send no "finished" alert (default 60)
 *   type, url       "webhook" and its URL, which gets {event, host, session, project?, click?}
 */
import { randomInt } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { updateJson } from "./setup.ts";

export type Event = "finished" | "failed" | "waiting" | "test";

/** Enough to recognise a generated topic, never enough to use one. */
const maskTopic = (topic: string) => `${topic.slice(0, Math.min(9, Math.floor(topic.length / 3)))}…`;

export interface Config {
	type: "ntfy" | "webhook";
	/** What is POSTed to: the root of the ntfy server, or the webhook. */
	url: string;
	topic?: string;
	token?: string;
	click?: string;
	includeProject: boolean;
	waitMs: number;
	minRunMs: number;
}

/** `problem` says what is wrong with the file without quoting it: it may hold secrets. */
export interface Loaded {
	state: "none" | "off" | "invalid" | "on";
	config?: Config;
	problem?: string;
	warnings: string[];
}

const PUBLIC_SERVER = "https://ntfy.sh";
const SEND_TIMEOUT_MS = 10_000;
const MAX_WAIT_S = 24 * 3600;
const TOPIC = /^[-_A-Za-z0-9]{1,64}$/;

const TEXT: Record<Event, { message: string; tag: string; priority: number }> = {
	finished: { message: "Finished", tag: "white_check_mark", priority: 3 },
	failed: { message: "Stopped with an error", tag: "x", priority: 4 },
	waiting: { message: "Waiting for your answer", tag: "question", priority: 4 },
	test: { message: "Test alert", tag: "bell", priority: 3 },
};

export const configPath = () => join(getAgentDir(), "oppi-push.json");

/** The topic is the only secret, so about 128 random bits, in characters that are easy to retype. */
export function newTopic(): string {
	const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
	return `oppi-${Array.from({ length: 26 }, () => alphabet[randomInt(alphabet.length)]).join("")}`;
}

function httpUrl(value: unknown): URL | undefined {
	if (typeof value !== "string" || !URL.canParse(value)) return undefined;
	const url = new URL(value);
	return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
}

/** The root of an ntfy server with a trailing slash, or undefined if this is not one. */
export function serverRoot(value: unknown): string | undefined {
	const url = httpUrl(value);
	// fetch() rejects credentials in a URL
	if (!url || url.username || url.password || url.search || url.hash) return undefined;
	return url.href.replace(/\/*$/, "/");
}

const isLoopback = (url: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(url).hostname);

export function parseConfig(data: any): Loaded {
	const warnings: string[] = [];
	const invalid = (problem: string): Loaded => ({ state: "invalid", problem, warnings });
	if (typeof data !== "object" || data === null || Array.isArray(data)) return invalid("it does not hold a JSON object");
	if (data.enabled === false) return { state: "off", warnings };

	const seconds = (key: string, fallback: number) => {
		const value = data[key];
		if (value === undefined) return fallback * 1000;
		if (typeof value === "number" && value >= 0 && value <= MAX_WAIT_S) return value * 1000;
		warnings.push(`"${key}" is not a number of seconds; using ${fallback}`);
		return fallback * 1000;
	};
	const config: Config = {
		type: data.type ?? "ntfy",
		url: "",
		includeProject: data.includeProject === true,
		waitMs: seconds("waitSeconds", 30),
		minRunMs: seconds("minRunSeconds", 60),
	};
	if (config.type === "ntfy") {
		const root = serverRoot(data.server ?? PUBLIC_SERVER);
		if (!root) return invalid('"server" is not a plain http(s) URL');
		if (typeof data.topic !== "string" || !TOPIC.test(data.topic)) return invalid('"topic" must be 1 to 64 letters, digits, - or _');
		config.url = root;
		config.topic = data.topic;
	} else if (config.type === "webhook") {
		const url = httpUrl(data.url);
		if (!url || url.username || url.password) return invalid('"url" is not an http(s) URL without a username or password');
		config.url = url.href;
	} else return invalid('"type" must be "ntfy" or "webhook"');

	if (data.token !== undefined) {
		if (typeof data.token !== "string" || !/^[\x21-\x7e]+$/.test(data.token)) return invalid('"token" is not a single word of plain characters');
		config.token = data.token;
		if (config.url.startsWith("http:") && !isLoopback(config.url)) warnings.push("the token is sent unencrypted over http");
	}
	if (data.click !== undefined) {
		const click = httpUrl(data.click);
		if (click) config.click = click.href;
		else warnings.push('"click" is not an http(s) URL, so it is ignored');
	}
	return { state: "on", config, warnings };
}

export function loadConfig(file = configPath()): Loaded {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch (error: any) {
		if (error?.code === "ENOENT") return { state: "none", warnings: [] };
		// a SyntaxError message quotes the file
		return { state: "invalid", problem: error?.code ? `it cannot be read (${error.code})` : "it is not valid JSON", warnings: [] };
	}
	const loaded = parseConfig(data);
	try {
		if (process.platform !== "win32" && statSync(file).mode & 0o077) loaded.warnings.push("other users may read the config; run chmod 600 on it");
	} catch {}
	return loaded;
}

/** What identifies a session in an alert. Taken when the event happens: ctx is unusable after a session switch. */
export interface Source {
	host: string;
	session: string;
	project: string;
}

const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, 64);

function sourceOf(ctx: ExtensionContext): Source {
	// The first two groups of a UUIDv7 are its millisecond; eight digits would repeat within a minute.
	return { host: clean(hostname()), session: ctx.sessionManager.getSessionId().slice(0, 13), project: clean(basename(ctx.cwd)) };
}

export function payload(event: Event, source: Source, config: Config): Record<string, unknown> {
	const project = config.includeProject && source.project ? source.project : undefined;
	const click = config.click ? { click: config.click } : {};
	if (config.type === "webhook") return { event, host: source.host, session: source.session, ...(project ? { project } : {}), ...click };
	const { message, tag, priority } = TEXT[event];
	return {
		topic: config.topic,
		title: project ? `oppi: ${project}` : "oppi",
		message: `${message} on ${source.host} (session ${source.session})`,
		tags: [tag],
		priority,
		...click,
	};
}

/** Send one alert. Returns why it failed, or undefined; the reason never holds a URL, topic or token. */
export async function send(event: Event, source: Source, config: Config, timeoutMs = SEND_TIMEOUT_MS): Promise<string | undefined> {
	try {
		const response = await fetch(config.url, {
			method: "POST",
			headers: { "content-type": "application/json", ...(config.token ? { authorization: `Bearer ${config.token}` } : {}) },
			body: JSON.stringify(payload(event, source, config)),
			redirect: "manual", // following one could turn the POST into a GET that "succeeds"
			signal: AbortSignal.timeout(timeoutMs),
		});
		void response.body?.cancel().catch(() => {});
		if (response.ok) return undefined;
		const hint =
			response.status === 401 || response.status === 403
				? ': the server wants a valid "token" in the config'
				: response.status === 429
					? ": too many alerts"
					: response.status >= 300 && response.status < 400
						? ": the server redirects; use its final URL"
						: "";
		return `HTTP ${response.status}${hint}`;
	} catch (error: any) {
		// Only codes: messages can quote the URL or a header.
		if (error?.name === "TimeoutError") return `no answer within ${timeoutMs / 1000} s`;
		const code = error?.cause?.code;
		return typeof code === "string" && /^\w+$/.test(code) ? `network error (${code})` : "network error";
	}
}

export default function oppiPush(pi: ExtensionAPI) {
	const disabled = () => process.env.OPPI_PUSH === "0";
	let tui = false;
	let inSetup = false;
	let started: number | undefined;
	let failed = false;
	let waiting: NodeJS.Timeout | undefined;
	let last: { event: Event; at: Date; error?: string } | undefined;

	const stopWaiting = () => {
		clearTimeout(waiting);
		waiting = undefined;
	};

	async function deliver(event: Event, source: Source, config: Config): Promise<string | undefined> {
		const at = new Date();
		const error = await send(event, source, config);
		last = { event, at, error };
		return error;
	}

	/** Fire and forget: Pi awaits event handlers, so they must not wait for the network. */
	function alert(event: Event, source: Source, config: Config | undefined) {
		if (config && !disabled()) void deliver(event, source, config).catch(() => {});
	}

	function status(): string {
		const loaded = loadConfig();
		const { config } = loaded;
		const lines: string[] = [];
		if (disabled()) lines.push("Phone alerts are off: OPPI_PUSH=0.");
		else if (loaded.state === "none") lines.push("Phone alerts are not set up. Run /push setup.");
		else if (loaded.state === "off") lines.push("Phone alerts are off. Run /push setup to turn them on.");
		else if (!config) lines.push(`Phone alerts are off: ${configPath()} has a problem: ${loaded.problem}.`);
		else {
			const target = config.type === "ntfy" ? `ntfy at ${config.url}, topic ${maskTopic(config.topic!)}` : `webhook at ${new URL(config.url).host}`;
			lines.push(
				`Phone alerts are on: ${target}`,
				`Sent when a run over ${config.minRunMs / 1000} s finishes, a run fails, or a question waits ${config.waitMs / 1000} s.`,
				`Config: ${configPath()}`,
			);
		}
		for (const warning of loaded.warnings) lines.push(`Warning: ${warning}.`);
		if (last) lines.push(`Last alert (${last.event}, ${last.at.toLocaleTimeString()}): ${last.error ? `failed, ${last.error}` : "sent"}.`);
		return lines.join("\n");
	}

	function subscribeText(config: Config): string {
		if (config.type !== "ntfy") return "Phone alerts are on. Check them with /push test.";
		return [
			"Phone alerts are on. In the ntfy app on your phone, subscribe to this topic:",
			`  ${config.topic}`,
			`  server: ${config.url.replace(/\/$/, "")}`,
			"Then run /push test. Anyone who knows the topic can read the alerts, so keep it private.",
			"They hold the event, this machine's hostname and a short session id.",
			`A finished run is only worth an alert after ${Math.round(config.minRunMs / 1000)} seconds, and a question once it has waited ${Math.round(config.waitMs / 1000)}.`,
		].join("\n");
	}

	async function setup(ctx: ExtensionContext) {
		// Parsed as if enabled, so that /push off can be undone without subscribing again.
		let current: Config | undefined;
		try {
			current = parseConfig({ ...JSON.parse(readFileSync(configPath(), "utf8")), enabled: true }).config;
		} catch {}
		const choices = {
			keep: `Keep the current ${current?.type === "webhook" ? "webhook" : "topic"} (${current && new URL(current.url).host})`,
			hosted: "ntfy.sh, the free public server",
			own: "My own ntfy server",
		};
		const choice = await ctx.ui.select("Send phone alerts through", current ? Object.values(choices) : [choices.hosted, choices.own]);
		if (choice === undefined) return;
		let server = PUBLIC_SERVER;
		if (choice === choices.own) {
			const typed = (await ctx.ui.input("URL of your ntfy server", "https://ntfy.example.com"))?.trim();
			if (!typed) return;
			const root = serverRoot(typed);
			if (!root) return ctx.ui.notify("That is not a plain http(s) URL, so nothing was changed.", "error");
			server = root.replace(/\/$/, "");
		}
		await updateJson(configPath(), (data) => {
			delete data.enabled;
			if (choice === choices.keep) return;
			// A token belongs to the server it was made for; never send it to another one.
			if (data.type === "webhook" || serverRoot(data.server ?? PUBLIC_SERVER) !== serverRoot(server)) delete data.token;
			Object.assign(data, { type: "ntfy", server, topic: newTopic() });
		});
		const { config, problem } = loadConfig();
		if (!config) return ctx.ui.notify(`Saved, but ${configPath()} has a problem: ${problem ?? "it was changed meanwhile"}.`, "error");
		const token = choice === choices.own ? `\nIf the server needs an access token, add "token" to ${configPath()}.` : "";
		ctx.ui.notify(subscribeText(config) + token, "info");
	}

	async function command(args: string, ctx: ExtensionContext) {
		const action = args.trim().toLowerCase();
		if (action === "" || action === "status") return ctx.ui.notify(status(), "info");
		if (action === "off") {
			stopWaiting();
			if (loadConfig().state === "none") return ctx.ui.notify("Phone alerts are not set up.", "info");
			await updateJson(configPath(), (data) => {
				data.enabled = false;
			});
			return ctx.ui.notify("Phone alerts are off for all sessions. /push setup turns them back on.", "info");
		}
		if (action !== "setup" && action !== "test") return ctx.ui.notify("Usage: /push [setup | test | off | status]", "warning");
		if (disabled()) return ctx.ui.notify("Phone alerts are off: OPPI_PUSH=0. Unset it and restart oppi.", "warning");
		if (action === "setup") {
			if (inSetup) return;
			inSetup = true;
			try {
				return await setup(ctx);
			} finally {
				inSetup = false;
			}
		}
		const { config } = loadConfig();
		if (!config) return ctx.ui.notify(status(), "warning");
		// Not awaited, so the editor stays usable. The session may be gone when the answer arrives.
		void deliver("test", sourceOf(ctx), config)
			.then((error) => ctx.ui.notify(error ? `Test alert failed: ${error}.` : "Test alert sent.", error ? "error" : "info"))
			.catch(() => {});
	}

	pi.on("session_start", (_event, ctx) => {
		tui = ctx.mode === "tui";
		if (!tui) return;
		pi.registerCommand("push", {
			description: "Phone alerts: setup, test, off or status",
			getArgumentCompletions: (prefix) => {
				// Nothing for a complete word: while suggestions are open, Enter accepts one instead of running the command.
				const names = ["setup", "test", "off", "status"].filter((name) => name.startsWith(prefix) && name !== prefix);
				return names.length ? names.map((name) => ({ value: name, label: name })) : null;
			},
			handler: async (args, commandCtx) => {
				try {
					await command(args, commandCtx);
				} catch (error) {
					commandCtx.ui.notify(`/push failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
			},
		});
	});

	// agent_start and agent_end repeat for retries and queued follow-ups; agent_settled ends the run.
	pi.on("agent_start", () => {
		started ??= Date.now();
		failed = false;
	});
	pi.on("agent_end", (event) => {
		const reply = event.messages.findLast((message) => message.role === "assistant");
		failed = reply?.role === "assistant" && reply.stopReason === "error";
	});
	pi.on("agent_settled", (event, ctx) => {
		const begun = started;
		started = undefined;
		stopWaiting();
		if (!tui || begun === undefined || event.aborted || disabled()) return;
		const { config } = loadConfig();
		if (!config) return;
		if (failed) alert("failed", sourceOf(ctx), config);
		else if (Date.now() - begun > config.minRunMs) alert("finished", sourceOf(ctx), config);
	});

	pi.on("ui_prompt_start", (_event, ctx) => {
		stopWaiting();
		if (!tui || started === undefined || inSetup || disabled()) return;
		const { config } = loadConfig();
		if (!config) return;
		const source = sourceOf(ctx);
		// Read the config again when it fires: another session may have run /push off.
		waiting = setTimeout(() => alert("waiting", source, loadConfig().config), config.waitMs);
		waiting.unref();
	});
	pi.on("ui_prompt_end", stopWaiting);
	pi.on("session_shutdown", stopWaiting);
}
