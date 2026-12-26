/**
 * First-run setup for the TUI: when a session starts with no usable model, offer to connect one.
 * `/setup` opens the same wizard later.
 *
 * The wizard never asks for a key: it points at an existing Hugging Face token file, hands over to
 * Pi's `/login`, or adds a local OpenAI-compatible server to models.json.
 *
 * It also asks before the first message goes to a provider nobody chose: without a saved default Pi
 * takes the first provider it finds credentials for, and exported AWS_* variables come first.
 * Print and JSON runs only get a line on stderr about that; RPC runs are left alone.
 */
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { get, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Default ports of Ollama, vLLM, llama.cpp (8080 in older versions) and LM Studio. */
export const PORTS = [11434, 8000, 9931, 8080, 1234];
const PROBE_TIMEOUT_MS = 1500;
const MAX_PROBE_BYTES = 1024 * 1024;
const MAX_MODELS = 500;
const MAX_ID_LENGTH = 200;
const PAGE = 12;
/** A "yes" in the terminal sooner than this is keys meant for the input box. */
const TOO_FAST_MS = 400;
const LOCK_STALE_MS = 30_000;
const HF_MODEL = "moonshotai/Kimi-K2.6";
const HF_CREDITS =
	"Note: free Hugging Face accounts include no monthly Inference Providers credits (PRO does), so requests can fail until billing is set up: https://huggingface.co/docs/inference-providers/pricing";

const CHOICES = {
	hf: "Hugging Face (Inference Providers)",
	anthropic: "Anthropic (Claude)",
	openai: "OpenAI",
	local: "A local model server (Ollama, vLLM, llama.cpp, ...)",
	skip: "Skip for now",
};

const isObject = (value: unknown): value is Record<string, any> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: any) => error?.code === "ENOENT";

/** Control, format (bidi, zero-width) and other characters that are invisible or steer the terminal. */
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const UNPRINTABLE_RUNS = new RegExp(`${UNPRINTABLE.source}+`, "gu");

/** Text from servers, files and the environment, as one printable line. */
export function oneLine(text: unknown, limit = 300): string {
	// cut first: the input can be megabytes
	const line = String(text ?? "").slice(0, limit * 4).replace(UNPRINTABLE_RUNS, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** What is wrong with models.json. Pi's own text quotes the file, which may hold keys. */
export function configProblem(error: string | undefined): string | undefined {
	if (!error) return undefined;
	if (!error.startsWith("Failed to parse")) return oneLine(error);
	const where = /\(line \d+ column \d+\)/.exec(error)?.[0];
	return `models.json is not valid JSON${where ? ` ${where}` : ""}, so Pi ignores it`;
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

/** Where `hf auth login` keeps the token. */
export function hfTokenPath(env: Record<string, string | undefined> = process.env, home = homedir()): string {
	// Absolute, because the path is saved and later read from other folders.
	const absolute = (path: string) => resolve(path.replace(/^~(?=\/|$)/, () => home));
	if (env.HF_TOKEN_PATH) return absolute(env.HF_TOKEN_PATH);
	return absolute(join(env.HF_HOME || join(env.XDG_CACHE_HOME || join(home, ".cache"), "huggingface"), "token"));
}

/** The `key` value that makes Pi read the token from the file each time it starts. */
export function catReference(path: string): string {
	return `!cat -- '${path.replaceAll("'", `'\\''`)}'`;
}

/** The same lock directory Pi takes around auth.json (proper-lockfile: `<file>.lock`). */
async function lock(path: string): Promise<() => Promise<void>> {
	const dir = `${path}.lock`;
	for (let attempt = 0; attempt < 40; attempt++) {
		try {
			await mkdir(dir);
			return () => rmdir(dir).catch(() => {});
		} catch (error: any) {
			if (error.code !== "EEXIST") throw error;
			const age = await stat(dir).then((s) => Date.now() - s.mtimeMs, () => 0);
			if (age > LOCK_STALE_MS) await rmdir(dir).catch(() => {});
			else await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	throw new Error(`${path} is locked by another process; nothing was changed.`);
}

/**
 * Read a JSON object file, change it and replace it atomically with mode 0600, or with the mode it had
 * (`keepMode`, for files that are not secret by nature). A file that does not parse is left alone.
 * Error messages never quote the content, which may hold keys.
 */
export async function updateJson(file: string, change: (data: Record<string, any>) => void, { keepMode = false } = {}): Promise<void> {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	// Write through a symlink (dotfile managers) instead of replacing it.
	let path = file;
	try {
		path = await realpath(file);
	} catch (error) {
		if (!missing(error)) throw error;
		if (await lstat(file).then((s) => s.isSymbolicLink(), () => false))
			throw new Error(`${file} is a broken symlink; nothing was changed.`);
	}
	const release = await lock(file);
	const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		let text = "";
		let mode = 0o600;
		try {
			if (keepMode) mode = (await stat(path)).mode & 0o777;
			text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
		} catch (error) {
			if (!missing(error)) throw error;
		}
		let data: unknown = {};
		if (text.trim()) {
			try {
				data = JSON.parse(text);
			} catch {
				throw new Error(`${file} is not plain JSON (syntax error or comments), so it was left unchanged. Edit it by hand.`);
			}
		}
		if (!isObject(data)) throw new Error(`${file} does not hold a JSON object, so it was left unchanged.`);
		change(data);
		const handle = await open(temp, "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await chmod(temp, mode); // the umask may have narrowed it
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
		await release();
	}
}

// ---------------------------------------------------------------------------------------------
// Local servers
// ---------------------------------------------------------------------------------------------

export interface Server {
	port: number;
	baseUrl: string;
	models: string[];
	/** The server answered 401/403: it wants a key, which the wizard does not collect. */
	locked?: boolean;
}

/** GET /v1/models with node:http, which ignores proxy settings. Anything unexpected means no server. */
function probe(port: number): Promise<Server | undefined> {
	const baseUrl = `http://localhost:${port}/v1`;
	return new Promise((resolve) => {
		const request = get(`${baseUrl}/models`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }, (response) => {
			if (response.statusCode === 401 || response.statusCode === 403) {
				response.resume();
				return resolve({ port, baseUrl, models: [], locked: true });
			}
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => {
				body += chunk;
				if (body.length > MAX_PROBE_BYTES) request.destroy();
			});
			response.on("error", () => resolve(undefined));
			response.on("close", () => resolve(undefined)); // no-op after "end"
			response.on("end", () => {
				try {
					const ids: string[] = JSON.parse(body)
						.data.map((m: any) => m?.id)
						// Embedding models cannot chat. Ids end up on the terminal and in models.json.
						.filter((id: unknown) => typeof id === "string" && id.trim() && id.length <= MAX_ID_LENGTH && !/embed/i.test(id) && !UNPRINTABLE.test(id));
					const models = [...new Set(ids)].slice(0, MAX_MODELS);
					resolve(response.statusCode === 200 && models.length ? { port, baseUrl, models } : undefined);
				} catch {
					resolve(undefined);
				}
			});
		});
		request.on("error", () => resolve(undefined));
	});
}

export async function probeServers(ports: number[] = PORTS): Promise<Server[]> {
	return (await Promise.all(ports.map(probe))).filter((s): s is Server => !!s);
}

/** Ask an Ollama or llama.cpp server whether the model takes images. Undefined when it does not say. */
export function seesImages(server: Server, model: string): Promise<boolean | undefined> {
	const ask = (method: string, path: string, body: string | undefined, look: (answer: any) => unknown) =>
		new Promise<boolean | undefined>((done) => {
			const request = httpRequest(
				new URL(path, server.baseUrl),
				{ method, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), headers: body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {} },
				(response) => {
					let text = "";
					response.setEncoding("utf8");
					response.on("data", (chunk) => {
						text += chunk;
						if (text.length > MAX_PROBE_BYTES * 8) request.destroy(); // Ollama adds the license and the template
					});
					response.on("error", () => done(undefined));
					response.on("close", () => done(undefined)); // no-op after "end"
					response.on("end", () => {
						try {
							const found = look(JSON.parse(text));
							done(response.statusCode === 200 && typeof found === "boolean" ? found : undefined);
						} catch {
							done(undefined);
						}
					});
				},
			);
			request.on("error", () => done(undefined));
			request.end(body);
		});
	return ask("POST", "/api/show", JSON.stringify({ model }), (a) => (Array.isArray(a.capabilities) ? a.capabilities.includes("vision") : undefined)).then(
		(found) => found ?? ask("GET", "/props", undefined, (a) => a.modalities?.vision),
	);
}

const sameUrl = (a: unknown, b: string) =>
	typeof a === "string" && a.replace("127.0.0.1", "localhost").replace(/\/+$/, "") === b;

/** Add the server to a models.json object, keeping what is there. Returns the provider id used. */
export function addServer(config: Record<string, any>, server: Server, sees?: { model: string; images: boolean }): string {
	if (config.providers === undefined) config.providers = {};
	if (!isObject(config.providers)) throw new Error('models.json has a "providers" value that is not an object.');
	const providers = config.providers;
	let id = Object.keys(providers).find((key) => sameUrl(providers[key]?.baseUrl, server.baseUrl));
	if (!id) {
		// Not "llama.cpp": that id is Pi's built-in router provider.
		const base = server.port === 11434 ? "ollama" : `local-${server.port}`;
		id = base;
		for (let n = 2; id in providers; n++) id = `${base}-${n}`;
		providers[id] = { baseUrl: server.baseUrl };
	}
	const provider = providers[id];
	provider.api ??= "openai-completions";
	provider.apiKey ??= "local"; // Pi lists a model only with a key; local servers ignore it
	const models: any[] = Array.isArray(provider.models) ? provider.models : [];
	const known = new Set(models.map((m) => m?.id));
	provider.models = [...models, ...server.models.filter((m) => !known.has(m)).map((m) => ({ id: m }))];
	// Without "input" Pi takes a model for text-only. What the user wrote there stays.
	const chosen = sees && provider.models.find((m: any) => m?.id === sees.model);
	if (chosen && chosen.input === undefined) chosen.input = sees.images ? ["text", "image"] : ["text"];
	return id;
}

// ---------------------------------------------------------------------------------------------
// Did anyone choose this provider?
// ---------------------------------------------------------------------------------------------

/** Session entry that records an explicit choice, so that resuming the session does not ask again. */
const CHOSEN = "oppi-provider";
/** Providers chosen in this process. Pi reloads extensions for each session, so module state is not enough. */
const chosen: Set<string> = ((globalThis as any)[Symbol.for("oppi.chosenProviders")] ??= new Set<string>());

/** Changes whenever the user picks a provider, for callers that cache unchosenProvider(). */
export const choices = () => chosen.size;

/** Where the provider's credential comes from, without the credential. */
export function credentialSource(ctx: ExtensionContext, provider: string): string {
	const { source, label } = ctx.modelRegistry.getProviderAuthStatus(provider);
	const name = oneLine(label, 80);
	if (source === "environment") return /^[A-Z][A-Z0-9_]*$/.test(name) ? `$${name}` : name || "your environment";
	if (source === "stored") return "auth.json (saved by /login or /setup)";
	if (source === "models_json_key") return "the key in models.json";
	if (source === "models_json_command") return "a command in models.json";
	if (source === "runtime") return "--api-key";
	return source === "fallback" ? "an extension" : "an unknown source";
}

/** A key someone set for this provider, as opposed to cloud credentials that are there for other work. */
function dedicatedCredential(ctx: ExtensionContext, provider: string): boolean {
	const { source, label } = ctx.modelRegistry.getProviderAuthStatus(provider);
	if (source === "environment") return !!label && label.split(", ").every((name) => /^[A-Z][A-Z0-9_]*$/.test(name) && name !== "AWS_PROFILE");
	return source === "stored" || source === "models_json_key" || source === "models_json_command" || source === "runtime";
}

/** The session says so, unless its file lies outside Pi's folder: a repository could supply that one. */
function recorded(ctx: ExtensionContext, provider: string): boolean {
	const file = ctx.sessionManager.getSessionFile();
	if (file && !resolve(file).startsWith(resolve(getAgentDir()) + sep)) return false;
	return ctx.sessionManager.getEntries().some((e: any) => e.type === "custom" && e.customType === CHOSEN && e.data?.provider === provider);
}

/**
 * Why Pi is using the current provider when the user never picked it, else undefined. Picked means:
 * --model, a choice in this process or session, the default in the user's own settings, or being the
 * only provider there is a dedicated key for. Settings of the repository do not count.
 */
export function unchosenProvider(ctx: ExtensionContext, argv: string[] = process.argv.slice(2)): string | undefined {
	const model = ctx.model;
	if (!model || model.id === "unknown" || chosen.has(model.provider)) return undefined;
	// Pi needs --model for --provider, and exits when it does not resolve.
	const flag = (name: string) => argv.slice(0, -1).includes(name);
	if (flag("--model") || (flag("--models") && ctx.scopedModels?.some((s) => s.model.provider === model.provider))) return undefined;
	const saved = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false }).getGlobalSettings().defaultProvider;
	if (saved === model.provider || recorded(ctx, model.provider)) return undefined;

	if (saved && !ctx.modelRegistry.getAvailable().some((m) => m.provider === saved))
		return `your saved default, ${oneLine(saved, 80)}, has no working credentials or models`;
	const last: any = ctx.sessionManager.getBranch().findLast((e: any) => e.type === "message" && e.message.role === "assistant");
	const before = last?.message.provider;
	if (before && before !== model.provider) return `this conversation used ${oneLine(before, 80)} before, which Pi could not restore`;
	const providers = new Set(ctx.modelRegistry.getAvailable().map((m) => m.provider));
	const only = providers.size === 1 && providers.has(model.provider);
	if (only && dedicatedCredential(ctx, model.provider)) return undefined;

	if (before) return "this conversation used it before, but you never picked or saved it";
	if (SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() }).getDefaultProvider() === model.provider) return "this folder's .pi/settings.json names it";
	return saved ? "Pi did not use your saved default" : `it found credentials (${credentialSource(ctx, model.provider)}) and no default is saved`;
}

// ---------------------------------------------------------------------------------------------
// Wizard
// ---------------------------------------------------------------------------------------------

interface Reply {
	/** The chosen option; undefined when the question was closed. */
	value?: string;
	/** Answered through pi.events, i.e. from the phone. */
	remote: boolean;
}

const CANCEL = "Cancel";

export default function (pi: ExtensionAPI) {
	let running = false;
	const open = new Set<AbortController>();

	/**
	 * Ask in the terminal and, over pi.events (the contract is in permissions.ts), on the phone. The first
	 * answer counts. The question goes to the phone as it is, so it must never hold a credential.
	 */
	async function question(ctx: ExtensionContext, title: string, options: string[], detail?: string): Promise<Reply> {
		const id = `setup-${randomBytes(8).toString("hex")}`;
		const here = new AbortController();
		const closed = new Promise<undefined>((done) => here.signal.addEventListener("abort", () => done(undefined), { once: true }));
		let answer: string | undefined;
		const resolve = (value: unknown): boolean => {
			if (here.signal.aborted || typeof value !== "string" || !options.includes(value)) return false;
			answer = value;
			here.abort();
			return true;
		};
		open.add(here);
		try {
			pi.events.emit("oppi:dialog", { id, kind: "select", title, detail, options: [...options], resolve });
			const local = here.signal.aborted ? undefined : await Promise.race([ctx.ui.select(detail ? `${title}\n${detail}` : title, options, { signal: here.signal }), closed]);
			return answer === undefined ? { value: here.signal.aborted ? undefined : local, remote: false } : { value: answer, remote: true };
		} finally {
			here.abort(); // from here on the phone is too late
			open.delete(here);
			pi.events.emit("oppi:dialog_end", { id });
		}
	}

	/** Pi's menu does not scroll, so long lists come in pages. Cancel comes first: an Enter too many does nothing. */
	async function pick(ctx: ExtensionContext, title: string, items: string[]): Promise<Reply> {
		for (let at = 0; ; ) {
			const page = items.slice(at, at + PAGE);
			const left = items.length - at - page.length;
			const turn = left ? `… ${left} more` : at ? "… back to the first" : undefined;
			const reply = await question(ctx, title, [CANCEL, ...page, ...(turn ? [turn] : [])]);
			if (reply.value === CANCEL) return { remote: reply.remote };
			if (reply.value === undefined || reply.value !== turn) return reply;
			at = left ? at + PAGE : 0;
		}
	}

	/** Put a built-in command in the editor; extensions cannot run it themselves. */
	function prefill(ctx: ExtensionContext, command: string) {
		const typed = ctx.ui.getEditorText().trim();
		const free = !typed || typed.startsWith("/setup");
		if (free) ctx.ui.setEditorText(command);
		ctx.ui.notify(
			`${free ? "Press Enter to run" : "Clear the input box, then run"} ${command}. Pi shows a pasted API key on screen, so check that no one is watching.`,
			"info",
		);
	}

	/** Remember that the user picked this provider. */
	function choose(ctx: ExtensionContext, provider: string) {
		chosen.add(provider);
		if (!recorded(ctx, provider)) pi.appendEntry(CHOSEN, { provider });
	}

	/** Select a model and make it the default, so the next start uses it too. */
	async function use(ctx: ExtensionContext, provider: string, modelId?: string, note = ""): Promise<boolean> {
		const models = ctx.modelRegistry.getAvailable().filter((m) => m.provider === provider);
		const model = models.find((m) => m.id === modelId) ?? models[0];
		if (!model || !(await pi.setModel(model))) {
			const reason = configProblem(ctx.modelRegistry.getError());
			ctx.ui.notify(`Saved, but no ${oneLine(provider)} model is available yet.${reason ? `\n${reason}` : ""} Try /model.`, "warning");
			return false;
		}
		choose(ctx, model.provider);
		// pi.setModel() lasts for this session only. Pi takes the same lock on settings.json.
		const kept = await updateJson(join(getAgentDir(), "settings.json"), (data) => {
			data.defaultProvider = model.provider;
			data.defaultModel = model.id;
		}, { keepMode: true }).then(
			() => "Change it with /model.",
			() => "To keep it, press Ctrl+S on it in /model.",
		);
		ctx.ui.notify(`Using ${oneLine(model.provider)}/${oneLine(model.id)}. ${kept}${note && `\n${note}`}`, "info");
		return true;
	}

	async function huggingFace(ctx: ExtensionContext) {
		if (ctx.modelRegistry.getAvailable().some((m) => m.provider === "huggingface")) {
			if (await use(ctx, "huggingface", HF_MODEL)) ctx.ui.notify(HF_CREDITS, "warning");
			return;
		}
		const token = hfTokenPath();
		const found =
			process.platform !== "win32" && (await stat(token).then((s) => s.isFile() && s.size > 0, () => false));
		if (
			!found ||
			!(await ctx.ui.confirm(
				"Use your Hugging Face token?",
				`Found ${oneLine(token)}. auth.json gets a reference to that file, not a copy of the token.\n${HF_CREDITS}`,
			))
		) {
			ctx.ui.notify(HF_CREDITS, "warning");
			return prefill(ctx, "/login huggingface");
		}
		const auth = join(getAgentDir(), "auth.json");
		const key = catReference(token);
		let existing = false;
		const save = (replace: boolean) =>
			updateJson(auth, (data) => {
				existing = !replace && data.huggingface !== undefined && data.huggingface?.key !== key;
				if (!existing) data.huggingface = { type: "api_key", key };
			});
		await save(false);
		if (existing) {
			if (!(await ctx.ui.confirm("Replace the saved Hugging Face credential?", `${auth} already has one.`))) return;
			await save(true);
		}
		await ctx.modelRegistry.refresh({ allowNetwork: false });
		if (await use(ctx, "huggingface", HF_MODEL)) ctx.ui.notify(HF_CREDITS, "warning");
	}

	async function local(ctx: ExtensionContext) {
		ctx.ui.notify(`Looking for servers on localhost ports ${PORTS.join(", ")}...`, "info");
		const found = await probeServers();
		const servers = found.filter((s) => !s.locked);
		for (const s of found.filter((s) => s.locked))
			ctx.ui.notify(
				`${s.baseUrl} requires an API key. Add it to ${join(getAgentDir(), "models.json")} yourself, with "apiKey": "$YOUR_ENV_VAR".`,
				"warning",
			);
		if (!servers.length) {
			ctx.ui.notify("No usable local server found. Start one (for example `ollama serve`, with a model pulled) and run /setup again.", "warning");
			return;
		}
		let server = servers[0];
		if (servers.length > 1) {
			const labels = servers.map((s) => `${s.baseUrl} (${s.models.length} model${s.models.length > 1 ? "s" : ""})`);
			const picked = await ctx.ui.select("Which server?", labels);
			if (picked === undefined) return;
			server = servers[labels.indexOf(picked)];
		}
		const model = server.models.length > 1 ? (await pick(ctx, "Which model?", server.models)).value : server.models[0];
		if (model === undefined) return;
		let images = await seesImages(server, model);
		if (images === undefined) {
			const reply = await ctx.ui.select(`Can ${oneLine(model, 100)} read images? The server does not say.`, ["No, or not sure", "Yes"]);
			if (reply === undefined) return;
			images = reply === "Yes";
		}
		let provider = "";
		const file = join(getAgentDir(), "models.json");
		await updateJson(file, (data) => {
			provider = addServer(data, server, { model, images });
		}, { keepMode: true });
		await ctx.modelRegistry.refresh({ allowNetwork: false });
		await use(
			ctx,
			provider,
			model,
			`${images ? "It can read images." : `Images are not sent to it (change "input" in models.json if it can read them).`} Saved to ${file}. If the server's context window is under 128k tokens, set "contextWindow" there.`,
		);
	}

	async function wizard(ctx: ExtensionContext) {
		if (running) return;
		running = true;
		try {
			const choice = await ctx.ui.select("Connect a model to oppi", Object.values(CHOICES));
			if (choice === CHOICES.hf) await huggingFace(ctx);
			else if (choice === CHOICES.anthropic) prefill(ctx, "/login anthropic");
			else if (choice === CHOICES.openai) prefill(ctx, "/login openai");
			else if (choice === CHOICES.local) await local(ctx);
			else ctx.ui.notify("Run /setup when you want to connect a model.", "info");
		} catch (error) {
			ctx.ui.notify(`Setup failed: ${oneLine(error instanceof Error ? error.message : error)}`, "error");
		} finally {
			running = false;
		}
	}

	/** Without a model Pi holds a placeholder that has no credentials. */
	const unconfigured = (ctx: ExtensionContext) =>
		!(ctx.model && ctx.modelRegistry.hasConfiguredAuth(ctx.model)) && !ctx.modelRegistry.getAvailable().length;

	/** Pick among the providers that already work. True when the message can go out. */
	async function another(ctx: ExtensionContext, remote: boolean): Promise<boolean> {
		const models = ctx.modelRegistry.getAvailable().filter((m) => m.provider !== ctx.model?.provider);
		const providers = [...new Set(models.map((m) => m.provider))];
		const labels = providers.map((p) => `${oneLine(ctx.modelRegistry.getProviderDisplayName(p), 60)} (${oneLine(p, 60)}, from ${credentialSource(ctx, p)})`);
		const connect = "Connect something else (at the computer, with /setup)";
		const picked = labels.length ? await pick(ctx, "Which provider?", [...labels, connect]) : { value: connect, remote };
		if (picked.value === connect) {
			// Signing in means typing at the computer. Opening the menu there would leave the phone waiting for it.
			if (picked.remote) await question(ctx, "Finish this at the computer", ["OK"], "Connecting a provider needs typing there: run /setup in the terminal, then send your message again. Nothing was sent.");
			else setTimeout(() => void wizard(ctx).catch(() => {}), 0); // once the text is back
			return false;
		}
		const provider = providers[labels.indexOf(picked.value ?? "")];
		if (!provider) return false;
		const ids = models.filter((m) => m.provider === provider).map((m) => m.id);
		if (ids.includes(HF_MODEL)) ids.unshift(...ids.splice(ids.indexOf(HF_MODEL), 1));
		const shown = ids.map((id) => oneLine(id));
		const model = ids.length > 1 ? (await pick(ctx, "Which model?", shown)).value : shown[0];
		return model !== undefined && use(ctx, provider, ids[shown.indexOf(model)]);
	}

	let asking = false;
	/** Ask about a provider nobody chose. False means that nothing may be sent. */
	async function allowed(ctx: ExtensionContext): Promise<boolean> {
		const why = unchosenProvider(ctx);
		if (!why) return true;
		if (asking) return false; // a second message while the question is open, e.g. from a phone
		asking = true;
		try {
			const model = ctx.model!;
			const name = oneLine(ctx.modelRegistry.getProviderDisplayName(model.provider), 60);
			const yes = `Use ${name} and remember it`;
			const other = "Choose another provider";
			const detail = `You have not chosen a provider. Pi picked ${oneLine(model.provider)}/${oneLine(model.id)} because ${why}.\nYour prompts and the code oppi reads will be sent there.`;
			let opened: number;
			let answer: Reply;
			do {
				opened = Date.now();
				answer = await question(ctx, `Send this to ${name}?`, [CANCEL, yes, other], detail);
				// the phone page has its own guard against stray taps
			} while (answer.value === yes && !answer.remote && Date.now() - opened < TOO_FAST_MS);
			if (answer.value === yes) return await use(ctx, model.provider, model.id);
			return answer.value === other && (await another(ctx, answer.remote));
		} finally {
			asking = false;
		}
	}
	/** Pi carries on when a handler throws, so a failing check has to count as "no". */
	const refused = (ctx: ExtensionContext) => allowed(ctx).then((ok) => !ok, () => true);

	pi.on("model_select", (event, ctx) => {
		if (ctx.mode === "tui" && event.source !== "restore") choose(ctx, event.model.provider); // /model or Ctrl+P
	});

	// Typed text, prompts on the command line, templates, and what extensions send (/init, the phone).
	pi.on("input", async (event, ctx) => {
		if (ctx.mode !== "tui") return;
		let note = "Not sent: no provider was chosen.";
		try {
			if (unconfigured(ctx)) {
				if (event.source !== "interactive") return; // Pi reports it
				note = "No model is connected yet. Run /setup to connect one, then send your message again.";
			} else if (!(await refused(ctx))) return;
		} catch {}
		try {
			if (event.source === "interactive") {
				const typed = ctx.ui.getEditorText();
				ctx.ui.setEditorText(typed.trim() ? `${event.text}\n${typed}` : event.text);
			} else note += ` The message was: ${oneLine(event.text, 80)}`;
			ctx.ui.notify(note, "warning");
		} catch {}
		return { action: "handled" };
	});
	// What reaches the provider without an "input" event: turns started by an extension, and summaries.
	pi.on("before_agent_start", async (_event, ctx) => {
		if (ctx.mode === "tui" && (await refused(ctx))) ctx.abort();
	});
	pi.on("session_before_compact", async (_event, ctx) => {
		if (ctx.mode === "tui" && (await refused(ctx))) return { cancel: true };
	});
	pi.on("session_before_tree", async (event, ctx) => {
		if (ctx.mode === "tui" && event.preparation.userWantsSummary && (await refused(ctx))) return { cancel: true };
	});

	// A question left open by a session that ends counts as unanswered.
	pi.on("session_shutdown", () => {
		for (const here of open) here.abort();
	});

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode === "print" || ctx.mode === "json") {
			const why = unchosenProvider(ctx);
			if (why)
				process.stderr.write(
					`oppi: using ${oneLine(ctx.model!.provider)}/${oneLine(ctx.model!.id)}, which you did not choose: ${why}. Pass --model, or save a default with /setup in oppi.\n`,
				);
			return;
		}
		if (ctx.mode !== "tui") return;
		pi.registerCommand("setup", {
			description: "Connect a model: Hugging Face, Anthropic, OpenAI or a local server",
			handler: async (_args, commandCtx) => wizard(commandCtx),
		});
		if (event.reason !== "startup") return;
		if (!unconfigured(ctx)) return;
		// Not awaited: Pi and the other extensions finish starting while the menu is open.
		setTimeout(() => void wizard(ctx).catch(() => {}), 0);
	});
}
