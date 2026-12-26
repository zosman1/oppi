/* oppi remote: phone UI. No dependencies, no build step.
 * Everything from the network is untrusted: it reaches the page only through textContent. */
"use strict";
const $ = (id) => document.getElementById(id);
const store = {
	get(key) { try { return JSON.parse(localStorage.getItem(`oppi.${key}`)); } catch { return null; } },
	set(key, value) {
		try {
			if (value == null) localStorage.removeItem(`oppi.${key}`);
			else localStorage.setItem(`oppi.${key}`, JSON.stringify(value));
		} catch {} // private browsing or full: the page still works until it is closed
	},
	keys() { try { return Object.keys(localStorage).filter((k) => k.startsWith("oppi.")).map((k) => k.slice(5)); } catch { return []; } },
};

/** h("div.a.b", {onclick, "aria-label": …}, "text", node, …): strings become text nodes. */
function h(spec, props, ...children) {
	const [tag, ...classes] = spec.split(".");
	const node = document.createElement(tag);
	if (classes.length) node.className = classes.join(" ");
	for (const [key, value] of Object.entries(props ?? {})) {
		if (value == null || value === false) continue;
		if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else node.setAttribute(key, value === true ? "" : value);
	}
	node.append(...children.filter((c) => c != null && c !== false));
	return node;
}
const str = (value) => (typeof value === "string" ? value : value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value));
const array = (value) => (Array.isArray(value) ? value : []);
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const base = (path) => str(path).replace(/\/+$/, "").split("/").pop() || str(path);
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function ago(ts) {
	const m = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000));
	if (Number.isNaN(m)) return "";
	return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}

/* ───────── hub API ───────── */

let token = store.get("token");
/** `definite`: the hub or session answered no. Otherwise the request may or may not have arrived. */
class ApiError extends Error {
	constructor(message, status, definite) { super(message.replace(/\.$/, "")); this.status = status; this.definite = definite; }
}
async function api(method, path, body, { timeout = 15000, headers = {}, raw = false } = {}) {
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), timeout);
	const auth = token ? { Authorization: `Bearer ${token}` } : {};
	const type = method === "GET" ? {} : { "Content-Type": raw ? "application/octet-stream" : "application/json" };
	const used = token;
	let res, data;
	try {
		res = await fetch(path, {
			method, signal: abort.signal, cache: "no-store", credentials: "omit",
			headers: { ...auth, ...type, ...headers },
			body: method === "GET" ? undefined : raw ? body : JSON.stringify(body ?? {}),
		});
		data = await res.json().catch(() => null);
		if (res.ok && data === null) throw new Error("bad response");
	} catch {
		throw new ApiError(navigator.onLine ? "No answer from the computer" : "This phone is offline", 0, false);
	} finally { clearTimeout(timer); }
	if (res.status === 401 && used && path !== "/api/pair") signedOut("This phone is no longer paired. Pair it again to continue.", used);
	if (!res.ok) throw new ApiError(str(data?.error?.message ?? data?.error) || `Error ${res.status}`, res.status, res.status < 500);
	return data;
}
async function rpc(sid, op, params = {}, { rid = newId(), timeout = 35000 } = {}) { // the hub itself gives up after 30 s
	const res = await api("POST", `/api/s/${encodeURIComponent(sid)}/rpc`, { rid, op, ...params }, { timeout });
	if (!res.ok) throw new ApiError(str(res.error?.message ?? res.error) || "The session refused this", 200, true);
	return res.data ?? {};
}

/* ───────── streams ───────── */

const STALE_MS = 45000;
/** SSE-format stream over fetch (EventSource cannot send a bearer token). Reconnects until stopped. */
class Stream {
	constructor(path, onMessage, onStatus) {
		Object.assign(this, { path, onMessage, onStatus, stopped: false, fails: 0, live: false, last: 0 });
		this.watch = setInterval(() => { if (this.abort && Date.now() - this.last > STALE_MS) this.abort.abort(); }, 5000);
		this.run();
	}
	async run() {
		while (!this.stopped) {
			let status = 0;
			this.abort = new AbortController();
			this.last = Date.now() - STALE_MS + 15000; // 15 s to connect
			try {
				const used = token;
				const res = await fetch(this.path(), { headers: { Authorization: `Bearer ${used}` }, signal: this.abort.signal, cache: "no-store", credentials: "omit" });
				status = res.status;
				if (this.stopped) return;
				if (status === 401) return signedOut("This phone is no longer paired. Pair it again to continue.", used);
				if (!res.ok || !res.body) throw new Error("bad status");
				this.live = true;
				this.last = Date.now();
				this.onStatus("live");
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buffer = "";
				for (;;) {
					const { done, value } = await reader.read();
					if (done || this.stopped) break;
					this.last = Date.now();
					this.fails = 0;
					buffer += decoder.decode(value, { stream: true });
					const blocks = buffer.split(/\r?\n\r?\n/);
					buffer = blocks.pop();
					for (const block of blocks) {
						const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
						if (!data || this.stopped) continue;
						try { this.onMessage(JSON.parse(data)); } catch (error) { console.error("bad stream message", error); }
					}
				}
			} catch {} // network failure, abort or bad status: all retried below
			this.abort.abort();
			this.abort = null;
			this.live = false;
			if (this.stopped) return;
			this.onStatus("down", status);
			const wait = this.now ? 0 : Math.min(15000, 800 * 2 ** this.fails) * (0.8 + Math.random() * 0.4);
			this.now = false;
			this.fails++;
			await new Promise((resolve) => { this.wake = resolve; setTimeout(resolve, wait); });
		}
	}
	/** Reconnect at once: when waiting, or when the open connection has been silent too long to trust. */
	kick(force) {
		if (this.live && !force && Date.now() - this.last < 20000) return;
		this.fails = 0;
		if (this.abort) { if (this.live || force) { this.now = true; this.abort.abort(); } }
		else this.wake?.();
	}
	stop() { this.stopped = true; clearInterval(this.watch); this.abort?.abort(); this.wake?.(); }
}
function banner(id, text) {
	$(id).hidden = !text;
	$(id).firstElementChild.textContent = text ?? "";
}
const downText = (since) => `${navigator.onLine ? "Reconnecting" : "This phone is offline"}.${since ? ` Last update ${clock(since)}.` : ""}`;

/* ───────── state ───────── */

const STATES = { working: "Working", waiting: "Needs you", idle: "Idle", error: "Error" };
const RANK = { waiting: 0, error: 1, working: 2, idle: 3 };
const MODES = {
	auto: ["Auto", "Edits and runs commands. Asks before destructive or outward-facing actions."],
	default: ["Ask first", "Asks before edits and commands."],
	"accept-edits": ["Accept edits", "Edits files freely. Asks before commands."],
	plan: ["Plan", "Reads and plans. Changes nothing until you approve."],
};
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const stateOf = (info) => (own(STATES, info?.state) ? info.state : "idle");
const nameOf = (info) => str(info?.name) || str(info?.title) || base(info?.cwd) || "Untitled session";
const modelName = (info) => (typeof info?.model === "object" ? str(info.model?.name ?? info.model?.id) : base(info?.model));

const sessions = new Map();
let listLoaded = false, listStream = null, listSeen = 0;
let S = null; // the open conversation
let listSerial = 0;
let starting = null; // {cwd, known, open(sid)} while the hub starts a session

async function loadList() {
	const serial = ++listSerial;
	const data = await api("GET", "/api/sessions");
	if (serial !== listSerial) return; // a newer list is on its way
	setList(array(data.sessions ?? data));
}
function setList(list) {
	sessions.clear();
	for (const info of list) if (info?.sid) sessions.set(info.sid, info);
	// the list is read from files and can be behind the open session's own stream, but it knows which have ended
	const listed = S && sessions.get(S.sid);
	if (listed && S.info?.updatedAt >= (listed.updatedAt ?? 0)) sessions.set(S.sid, S.info);
	else if (listed) S.info = listed;
	if (S) renderInfo();
	listLoaded = true;
	listSeen = Date.now();
	const started = starting && list.find((i) => i?.cwd === starting.cwd && !starting.known.has(i.sid));
	if (started) starting.open(started.sid);
	// drafts and unsent messages of sessions that ended over a week ago
	for (const key of store.keys()) {
		const [kind, sid] = key.split(".");
		if ((kind === "out" || kind === "draft") && !sessions.has(sid) && !(store.get(key)?.at > Date.now() - 7 * 864e5)) store.set(key, null);
	}
	renderList();
}
function renderList() {
	const waiting = [...sessions.values()].filter((s) => stateOf(s) === "waiting");
	document.title = `${waiting.length ? `(${waiting.length}) ` : ""}oppi remote`;
	const elsewhere = waiting.filter((s) => s.sid !== S?.sid).length;
	$("others").hidden = !elsewhere;
	$("others").textContent = elsewhere;
	$("others").setAttribute("aria-label", `${elsewhere} other sessions need you`);
	if (S) return;
	const sorted = [...sessions.values()].sort((a, b) => RANK[stateOf(a)] - RANK[stateOf(b)] || new Date(b.updatedAt) - new Date(a.updatedAt));
	const mine = array(store.get("mine"));
	const same = (a, key) => sorted.filter((b) => key(a) && key(b) === key(a)).length > 1;
	const cards = sorted.map((info) => {
		// where it was started, as far as is known; what else tells sessions with one title apart
		const from = info.startedFrom === "phone" || mine.includes(info.sid) ? "Started from phone" : info.startedFrom === "terminal" ? "Started in a terminal" : null;
		const twin = same(info, (i) => `${nameOf(i)}\n${str(i.cwd)}`), shared = same(info, (i) => i.sessionId);
		const began = twin && info.startedAt ? `${from ? "" : "Started "}${from ? "at " : ""}${clock(info.startedAt)}` : null;
		const origin = [[from, began].filter(Boolean).join(" "), twin && info.pid ? `process ${info.pid}` : null].filter(Boolean).join(" · ");
		const state = stateOf(info);
		const bits = [state === "working" && info.tool ? `Running ${str(info.tool)}` : null, typeof info.contextPercent === "number" ? `${Math.round(info.contextPercent)}% context` : null, ago(info.updatedAt)];
		return h(`button.card.${state}`, { onclick: () => { location.hash = `s=${encodeURIComponent(info.sid)}`; } },
			h("div.top", {}, h("b", {}, nameOf(info)), h(`span.pill.${state}`, {}, STATES[state])),
			h("div.muted", {}, str(info.cwd)), origin ? h("div.muted", {}, origin) : null,
			shared ? h("div.warn", {}, "This conversation is open in more than one place") : null, h("div.muted", {}, bits.filter(Boolean).join(" · ")));
	});
	if (!cards.length) cards.push(h("p.empty", {}, listLoaded ? "No sessions yet. Tap New to start one, or run /remote in an oppi session on your computer." : "Loading…"));
	$("list").replaceChildren(...cards);
}
setInterval(() => { if (token && !S && !document.hidden) renderList(); }, 30000);

/* ───────── conversation ───────── */

function openSession(sid) {
	closeSession();
	S = {
		sid, info: sessions.get(sid), epoch: null, seq: null, items: new Map(), order: [], nodes: new Map(), todos: [], dialogs: [], queue: [],
		outbox: array(store.get(`out.${sid}`)?.messages).map((m) => (m.state === "sending" ? { ...m, state: "unsure" } : m)),
		files: [], deliver: "steer", commands: null, loaded: false, more: false, seen: 0, gapAt: 0, chain: Promise.resolve(), stopping: false,
	};
	const me = S;
	const unsent = S.outbox.filter((m) => m.state === "new"); // written in the New session sheet
	$("log").replaceChildren(h("p.empty", {}, "Loading…"));
	$("text").value = str(store.get(`draft.${sid}`)?.text);
	$("todos").open = false;
	$("jump").hidden = true;
	banner("chatBanner");
	renderInfo(); renderTodos(); renderAsk(); renderOutbox(); renderFiles(); grow();
	S.stream = new Stream(
		() => `/api/s/${encodeURIComponent(sid)}/stream${me.epoch != null && me.seq != null ? `?epoch=${encodeURIComponent(me.epoch)}&seq=${encodeURIComponent(me.seq)}` : ""}`,
		(message) => { if (S === me) onBridge(message); },
		(status, code) => {
			if (S !== me) return;
			me.gone = status === "down" && (code === 404 || code === 410);
			if (me.gone && sessions.delete(sid)) renderList();
			banner("chatBanner", status === "live" ? null : me.gone ? "This session has ended or cannot be reached." : downText(me.seen));
			if (me.gone && !me.loaded) $("log").replaceChildren(h("p.empty", {}, "This session is not running."));
			renderInfo();
		},
	);
	unsent.forEach(deliver);
}
function closeSession() {
	if (!S) return;
	saveDraft();
	S.stream.stop();
	for (const f of S.files) if (f.url) URL.revokeObjectURL(f.url);
	S = null;
	hideSuggest();
}
function resync() { S.epoch = S.seq = null; S.stream.kick(true); }

function onBridge(m) {
	S.seen = Date.now();
	if (m.t === "hello") {
		if (S.epoch != null && m.epoch !== S.epoch) {
			S.epoch = S.seq = null;
			S.outbox = S.outbox.filter((x) => x.state !== "delivered"); // those belong to the conversation that was replaced
		}
		setInfo(m.info);
	} else if (m.t === "snapshot") {
		follow(() => onSnapshot(m));
	} else if (m.t === "ev") {
		if (m.epoch !== S.epoch) { if (S.loaded) resync(); return; }
		if (m.seq <= S.seq) return;
		// a gap means events were lost; resync, but never in a tight loop
		if (m.seq > S.seq + 1 && Date.now() - S.gapAt > 10000) { S.gapAt = Date.now(); return resync(); }
		S.seq = m.seq;
		onEvent(m);
	}
}
function onSnapshot(m) {
	const items = array(m.items).filter((i) => i?.id != null);
	// keep history loaded earlier only when it joins up with this snapshot
	const join = m.epoch === S.epoch || S.epoch == null ? S.order.indexOf(items[0]?.id) : -1;
	const kept = join > 0 ? S.order.slice(0, join) : [];
	if (!kept.length) S.more = !!m.more;
	S.epoch = m.epoch; S.seq = m.seq;
	const keep = new Map(kept.map((id) => [id, S.items.get(id)]));
	S.items = new Map([...keep, ...items.map((i) => [i.id, i])]);
	S.order = [...S.items.keys()];
	for (const id of S.nodes.keys()) if (!S.items.has(id)) S.nodes.delete(id);
	S.loaded = true;
	S.todos = array(m.todos); S.dialogs = array(m.dialogs); S.queue = array(m.queue);
	$("log").replaceChildren(...S.order.map((id) => paint(S.items.get(id))));
	if (!S.order.length) $("log").append(h("p.empty", {}, "Nothing here yet. Send the first message."));
	reconcile(); renderTodos(); renderAsk(); renderInfo();
}
function onEvent(m) {
	if (m.k === "item" && m.item?.id != null) follow(() => upsert(m.item), true);
	else if (m.k === "delta") {
		const item = S.items.get(m.id) ?? { id: m.id, role: "assistant", text: "", ts: Date.now() };
		const next = { ...item, text: str(item.text) + str(m.text) };
		S.items.set(m.id, next);
		if (item !== next && !S.nodes.has(m.id)) return follow(() => upsert(next), true);
		schedulePaint(m.id);
	} else if (m.k === "state") follow(() => setInfo(m.info));
	else if (m.k === "todos") { S.todos = array(m.todos); follow(renderTodos); }
	else if (m.k === "queue") {
		for (const x of S.outbox) if (inQueue(x)) settle(x); // it may be leaving the queue for the conversation
		S.queue = array(m.queue);
		follow(renderOutbox);
	}
	else if (m.k === "dialog" && m.dialog?.id != null) {
		S.dialogs = [...S.dialogs.filter((d) => d.id !== m.dialog.id), m.dialog];
		follow(renderAsk);
	} else if (m.k === "dialog_end") { S.dialogs = S.dialogs.filter((d) => d.id !== m.id); follow(renderAsk); }
}
const dirty = new Set();
function schedulePaint(id) {
	if (!dirty.size) requestAnimationFrame(() => {
		const ids = [...dirty];
		dirty.clear();
		if (S) follow(() => ids.forEach((i) => S.items.has(i) && paint(S.items.get(i))), true);
	});
	dirty.add(id);
}
function upsert(item) {
	if (!S.order.length) $("log").replaceChildren();
	S.items.set(item.id, item);
	const known = S.nodes.has(item.id);
	if (!known && item.role === "user" && !item.rid) {
		// the bridge had given up on this one, but it was taken after all: do not offer to send it twice
		const late = S.outbox.find((m) => (m.state === "refused" || m.state === "unsure") && m.text === str(item.text).trim());
		if (late) S.outbox = S.outbox.filter((m) => m !== late);
	}
	const node = paint(item);
	if (!known) { S.order.push(item.id); $("log").append(node); }
	if (item.role === "user") {
		reconcile();
		// a queued message has started its own turn, which can be stopped again
		if (!known && S.stopping) { S.stopping = false; renderInfo(); }
	}
}
function setInfo(info) {
	if (!info) return;
	const merged = S.info = { ...S.info, ...info, sid: S.sid };
	if (sessions.has(S.sid) || !listLoaded) sessions.set(S.sid, merged);
	if (merged.state === "idle" || merged.state === "error") S.stopping = false;
	renderInfo(); renderOutbox(); renderList();
}
function renderInfo() {
	const info = S.info, state = stateOf(info), busy = state === "working" || state === "waiting";
	const context = typeof info?.contextPercent === "number" ? Math.round(info.contextPercent) : null;
	$("title").textContent = info ? nameOf(info) : "Session";
	$("subtitle").textContent = [base(info?.cwd), context == null ? null : `${context}% context`].filter(Boolean).join(" · ");
	$("state").hidden = !info || S.gone;
	$("state").className = `pill ${state}`;
	$("state").textContent = STATES[state];
	$("context").hidden = context == null;
	$("context").value = context ?? 0;
	$("context").classList.toggle("high", context >= 80);
	$("mode").textContent = own(MODES, info?.mode)?.[0] ?? (str(info?.mode) || "Mode");
	$("model").textContent = [modelName(info) || "Model", info?.thinking && info.thinking !== "off" ? str(info.thinking) : null].filter(Boolean).join(" · ");
	$("composer").hidden = $("openMenu").hidden = !!S.gone;
	$("stop").hidden = !busy;
	$("stop").disabled = S.stopping;
	$("deliver").hidden = !busy;
	for (const b of $("deliver").children) b.setAttribute("aria-checked", String(b.dataset.deliver === S.deliver));
	$("activity").hidden = state !== "working" || !S.loaded;
	$("activity").textContent = S.stopping ? "Stopping…" : info?.tool ? `Running ${str(info.tool)}…` : "Working…";
	renderSend();
}
function renderTodos() {
	const box = $("todos"), list = S.todos, done = list.filter((t) => t.status === "completed").length;
	box.hidden = !list.length || done === list.length;
	const active = list.find((t) => t.status === "in_progress");
	box.firstElementChild.textContent = `Tasks ${done}/${list.length}${active ? ` · ${str(active.content)}` : ""}`;
	box.lastElementChild.replaceChildren(...todoRows(list));
}
const todoRows = (list) => list.map((t) => {
	const state = t?.status === "completed" || t?.status === "in_progress" ? t.status : "pending";
	return h(`li.${state}`, {}, `${{ completed: "✓", in_progress: "▸", pending: "○" }[state]} ${str(t?.content)}`);
});

const scroller = $("scroller");
const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
/** Change the page and stay at the end if the reader was there; otherwise leave them where they are. */
function follow(change, isNews) {
	const stick = atEnd();
	change();
	if (stick) scroller.scrollTop = scroller.scrollHeight;
	else if (isNews) $("jump").hidden = false;
}
const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; $("jump").hidden = true; };
let stuck = true;
scroller.addEventListener("scroll", () => { stuck = atEnd(); if (stuck) $("jump").hidden = true; }, { passive: true });
// a question, the task list or the keyboard takes room from the conversation: keep its end in view
new ResizeObserver(() => { if (stuck) toEnd(); }).observe(scroller);
$("jump").onclick = toEnd;
$("older").onclick = async () => {
	const me = S, button = $("older");
	button.disabled = true;
	try {
		const data = await rpc(me.sid, "history", { beforeId: me.order[0], limit: 100 });
		if (S !== me) return;
		const items = array(data.items ?? data).filter((i) => i?.id != null && !me.items.has(i.id));
		me.more = !!data.more;
		me.items = new Map([...items.map((i) => [i.id, i]), ...me.items]);
		me.order = [...me.items.keys()];
		const before = scroller.scrollHeight - scroller.scrollTop;
		$("log").prepend(...items.map(paint));
		$("older").hidden = !me.more;
		scroller.scrollTop = scroller.scrollHeight - before;
	} catch (error) { toast(`Could not load earlier messages. ${error.message}.`); } finally { button.disabled = false; }
};

/* ───────── message rendering ───────── */

/** How the bridge and the providers say what the terminal calls "Interrupted" (see keys.ts). */
const INTERRUPTED = /^(Stopped\.|(Error: )?((This |The )?(operation|request|user) (was )?aborted( a request)?|Request was aborted)\.?)$/i;
/** Create or refresh the node for an item. A fold the reader opened stays open. */
function paint(item) {
	let node = S.nodes.get(item.id);
	if (node?.item === item) return node.el;
	if (!node) S.nodes.set(item.id, (node = { el: h("div.item"), open: new Set() }));
	node.item = item;
	const el = node.el, sid = S.sid;
	el.className = `item ${item.role === "user" ? "user" : ""}`;
	const cut = item.truncated ? h("div.note", {}, "Cut to 20 KB here. The full text is on the computer.") : null;
	const fold = (key, cls, summary, body) => {
		const box = h(`details.fold${cls}`, {}, h("summary", {}, ...summary)); // the body is built on first open
		const fill = () => { if (box.open && box.children.length === 1) box.append(h("div.body", {}, ...body())); };
		if (node.open.has(key)) { box.open = true; fill(); }
		box.addEventListener("toggle", () => {
			if (!box.isConnected || S?.sid !== sid) return;
			if (box.open) node.open.add(key); else node.open.delete(key);
			fill();
		});
		return box;
	};
	if (item.role === "tool") {
		const tool = item.tool ?? {}, running = tool.status === "running", bad = tool.status === "error";
		const todos = tool.name === "todo" && !bad ? parsed(tool.args)?.todos : null;
		const mark = running ? "…" : bad ? "✗" : "✓", seconds = tool.durationMs >= 1000 ? ` ${Math.round(tool.durationMs / 1000)}s` : "";
		if (Array.isArray(todos)) {
			const active = todos.find((t) => t?.status === "in_progress");
			el.replaceChildren(fold("tool", running ? ".run" : ".good",
				[h("span.mark", { "aria-label": running ? "running" : "done" }, mark), h("b", {}, todos.length ? "Tasks" : "Tasks cleared"),
					todos.length ? ` ${todos.filter((t) => t?.status === "completed").length}/${todos.length}` : "", active ? h("span.muted", {}, ` · ${str(active.content)}`) : null].filter((x) => x != null),
				() => [h("ul.todos", {}, ...todoRows(todos))]));
		} else el.replaceChildren(fold("tool", bad ? ".bad" : running ? ".run" : ".good",
			[h("span.mark", { "aria-label": running ? "running" : bad ? "failed" : "done" }, mark), h("b", {}, str(tool.name)), h("span.arg", {}, brief(tool.args) + seconds)],
			() => [tool.diff ? diffPre(str(tool.diff)) : null, tool.output || !tool.diff ? h("pre.wrap", {}, str(tool.output) || (running ? "No output yet" : "No output")) : null, cut]));
	} else if (item.role === "user") {
		const images = Number(item.images) || 0;
		// the bridge lists uploads by their path on the computer, which means nothing here
		const [, text, paths] = str(item.text).match(/^([^]*?)\n*Attached files:\n((?:\/[^\n]*\/oppi-remote\/uploads\/[^\n]*\n?)+)$/) ?? [null, str(item.text), ""];
		const files = paths ? paths.trim().split("\n").length : 0;
		const named = array(item.files).map((f) => str(f?.name ?? f)).filter(Boolean).map(base);
		el.replaceChildren(h("div.bubble", {}, text, named.length ? h("div.note", {}, named.join(", ")) : files ? h("div.note", {}, `${files} file${files > 1 ? "s" : ""} attached`) : images ? h("div.note", {}, `${images} image${images > 1 ? "s" : ""} attached`) : null));
		if (cut) el.append(cut);
	} else if (item.role === "notice" && str(item.text).startsWith("Attached by the user to the message above")) {
		// what attach.ts adds for the model: name the files, and keep their contents folded away
		const paths = new Set([...str(item.text).matchAll(/^(?:<file-data id="[^"\n]*" path|Attached:)[ =]"([^"\n]+)"/gm)].map((m) => m[1]));
		const names = [...paths].map((p) => (p.includes("/oppi-remote/uploads/") ? store.get("names")?.[base(p)] ?? "file from your phone" : base(p)));
		el.replaceChildren(fold("attached", "", [h("span.muted", {}, `Attached ${names.join(", ") || "files"}`)], () => [h("pre.wrap", {}, str(item.text)), cut].filter(Boolean)));
	} else if (item.role === "notice") el.replaceChildren(h("div.notice", {}, INTERRUPTED.test(str(item.text)) ? "Interrupted" : str(item.text)));
	else {
		el.replaceChildren(...[
			item.thinking ? fold("thinking", "", [h("span.muted", {}, "Thinking")], () => [h("pre.wrap", {}, str(item.thinking))]) : null,
			h("div.md", {}, ...markdown(str(item.text))), cut].filter(Boolean));
	}
	return el;
}
const parsed = (args) => { try { return typeof args === "string" ? JSON.parse(args) : args; } catch { return null; } };
function brief(args) {
	const a = parsed(args);
	if (!a || typeof a !== "object") return str(args).slice(0, 300);
	return (str(a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.query) || (Object.keys(a).length ? JSON.stringify(a) : "")).slice(0, 300);
}
function diffPre(text) {
	const pre = h("pre");
	for (const line of text.split("\n")) {
		const cls = /^(\+\+\+|---|@@)/.test(line) ? "hunk" : line[0] === "+" ? "add" : line[0] === "-" ? "del" : "";
		pre.append(cls ? h(`span.${cls}`, {}, line) : line, "\n");
	}
	return pre;
}
/** The Markdown that models use most. Anything else shows as the text it is. */
function markdown(text) {
	const out = [], lines = text.split("\n");
	const take = (from, test) => { let i = from; while (i < lines.length && test(lines[i])) i++; return i; };
	const item = /^\s*([-*+]|\d{1,3}[.)])\s+/;
	const isTable = (i) => lines[i].includes("|") && lines[i + 1]?.includes("|") && lines[i + 1].includes("-") && /^[\s|:-]+$/.test(lines[i + 1]);
	for (let i = 0; i < lines.length; ) {
		const line = lines[i];
		const fence = line.match(/^\s*(```+|~~~+)/);
		if (fence) {
			const end = take(i + 1, (l) => !l.trim().startsWith(fence[1]));
			out.push(h("pre", {}, lines.slice(i + 1, end).join("\n")));
			i = end + 1;
		} else if (!line.trim()) i++;
		else if (/^#{1,6}\s/.test(line)) { out.push(h("h3", {}, ...inline(line.replace(/^#+\s+/, "")))); i++; }
		else if (isTable(i)) { const end = take(i + 2, (l) => l.includes("|") && l.trim()); out.push(table(lines.slice(i, end))); i = end; }
		else if (/^>/.test(line)) { const end = take(i, (l) => /^>/.test(l)); out.push(h("blockquote", {}, ...inline(lines.slice(i, end).map((l) => l.replace(/^>\s?/, "")).join("\n")))); i = end; }
		else if (item.test(line)) {
			const end = take(i, (l) => item.test(l) || /^\s+\S/.test(l));
			const rows = [];
			for (const l of lines.slice(i, end)) if (item.test(l)) rows.push(l.replace(item, "")); else rows[rows.length - 1] += ` ${l.trim()}`;
			const number = line.match(/^\s*(\d+)/);
			out.push(h(number ? "ol" : "ul", number ? { start: number[1] } : {}, ...rows.map((r) => h("li", {}, ...inline(r)))));
			i = end;
		} else {
			let end = i + 1;
			while (end < lines.length && lines[end].trim() && !/^(#{1,6}\s|>|\s*(```|~~~))/.test(lines[end]) && !item.test(lines[end]) && !isTable(end)) end++;
			const p = h("p");
			lines.slice(i, end).forEach((l, n) => p.append(...(n ? [h("br")] : []), ...inline(l)));
			out.push(p);
			i = end;
		}
	}
	return out;
}
/** Cells wrap, with a minimum width; a table with many columns scrolls sideways inside its own box. */
function table(rows) {
	const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replaceAll("\\|", "|"));
	const align = cells(rows[1]).map((c) => (c.endsWith(":") && !c.startsWith(":") ? ".right" : ""));
	const row = (tag, line) => h("tr", {}, ...cells(line).map((c, n) => h(`${tag}${align[n] ?? ""}`, {}, ...inline(c))));
	return h("div.table", {}, h("table", {}, h("thead", {}, row("th", rows[0])), h("tbody", {}, ...rows.slice(2).map((l) => row("td", l)))));
}
function inline(text) {
	const out = [], token = /`([^`\n]{1,2000})`|\*\*([^*\n]{1,1000})\*\*|\[([^\]\n]{1,300})\]\((https?:\/\/[^\s()]{1,1000})\)|(https?:\/\/[^\s<>()"'`]{1,1000})/g;
	let at = 0;
	for (const m of text.matchAll(token)) {
		out.push(text.slice(at, m.index));
		at = m.index + m[0].length;
		if (m[1]) out.push(h("code", {}, m[1]));
		else if (m[2]) out.push(h("strong", {}, m[2]));
		else out.push(link(m[4] ?? m[5], m[3]));
	}
	out.push(text.slice(at));
	return out;
}
function link(raw, label) {
	const href = raw.replace(/[.,;:!?]+$/, "");
	let host;
	try { host = new URL(href).host; } catch { return label ?? raw; }
	const a = h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label ?? href);
	return h("span", {}, a, label ? ` (${host})` : raw.slice(href.length)); // show where a labelled link really goes
}

/* ───────── sending ───────── */

const saveOutbox = (s = S) => store.set(`out.${s.sid}`, s.outbox.length ? { at: Date.now(), messages: s.outbox } : null);
const saveDraft = () => store.set(`draft.${S.sid}`, $("text").value ? { at: Date.now(), text: $("text").value } : null);
const SETTLE_MS = 4000; // how long the transcript may take to show a delivered message
const isCommand = (text) => /^\/[a-z][\w:.-]*(\s|$)/i.test(text);

function renderSend() {
	const uploading = S.files.some((f) => f.state === "uploading"), ready = S.files.some((f) => f.state === "ready");
	$("send").disabled = uploading || !($("text").value.trim() || ready);
}
$("send").onclick = () => {
	const text = $("text").value.trim(), files = S.files.filter((f) => f.state === "ready");
	if ($("send").disabled) return;
	if (S.files.some((f) => f.state === "failed")) return toast("A file did not upload. Retry it or remove it first.");
	const command = isCommand(text);
	if (command && files.length) return toast("Commands cannot carry files.");
	const busy = !$("deliver").hidden;
	const message = {
		rid: newId(), op: command ? "command" : "send", text, files: files.map((f) => ({ path: f.path, name: f.name })), deliver: S.deliver, busy,
		at: Date.now(), state: "sending",
	};
	S.outbox.push(message);
	for (const f of S.files) if (f.url) URL.revokeObjectURL(f.url);
	S.files = [];
	$("text").value = "";
	saveDraft(); hideSuggest(); grow(); renderFiles();
	deliver(message);
	toEnd();
};
function deliver(message) {
	const me = S;
	message.state = "sending";
	delete message.error;
	message.tried ??= Date.now();
	saveOutbox(me); follow(renderOutbox);
	// one at a time, so that messages arrive in the order they were written
	me.chain = me.chain.then(async () => {
		if (!token) return;
		try {
			const params = message.op === "command" ? { text: message.text } : { text: message.text, files: message.files.map((f) => f.path), deliver: message.deliver };
			const data = await rpc(me.sid, message.op, params, { rid: message.rid, timeout: 35000 });
			message.state = "delivered";
			if (S === me) settle(message);
			if (message.op === "command") {
				me.outbox = me.outbox.filter((m) => m !== message);
				if (S === me) toast(str(data.text ?? data.message) || `Sent ${message.text.split(/\s/)[0]}`);
			}
		} catch (error) {
			message.state = error.definite ? "refused" : "unsure";
			message.error = error.message;
		}
		if (!token) return;
		saveOutbox(me);
		if (S === me) follow(reconcile);
	});
}
/** The hub puts the device id in front of the rid, so that two phones cannot collide. */
const sameRid = (full, rid) => typeof full === "string" && (full === rid || full.endsWith(`-${rid}`));
const inQueue = (message) => S.queue.some((q) => sameRid(q?.rid, message.rid));
/** Wait a little before saying that a delivered message is missing from the conversation. */
function settle(message) {
	const me = S;
	message.settledAt = Date.now();
	for (const ms of [1100, SETTLE_MS + 100]) setTimeout(() => { if (S === me) follow(renderOutbox); }, ms);
}
/** Drop each outbox bubble once the transcript shows the message, even if its delivery was never confirmed. */
function reconcile() {
	const seen = [...S.items.values()].filter((i) => i.role === "user" && i.rid);
	S.outbox = S.outbox.filter((m) => !seen.some((i) => sameRid(i.rid, m.rid)));
	saveOutbox(); renderOutbox();
}
function renderOutbox() {
	const drop = (m) => { S.outbox = S.outbox.filter((x) => x !== m); saveOutbox(); renderOutbox(); };
	const mine = S.outbox.map((m) => {
		const failed = m.state === "unsure" || m.state === "refused";
		// the bridge remembers a rid for 10 minutes; after that a retry could run twice
		const old = m.state === "unsure" && Date.now() - (m.tried ?? m.at) > 9 * 60000;
		const queued = inQueue(m);
		const idle = $("stop").hidden && !queued && m.state === "delivered" && Date.now() - (m.settledAt ?? 0) > (m.busy ? 1000 : SETTLE_MS);
		// a session that asks something first takes the message once that is answered
		const blocked = m.state !== "delivered" && $("activity").hidden ? S.dialogs[0] : null;
		const status = blocked ? `Not sent yet. ${blocked.local ? "The computer is asking something first" : "Answer the question first"}` : m.state === "sending" ? "Sending…" : m.state === "refused" ? `Not sent. ${m.error}` : m.state === "unsure" ? `Not confirmed${m.error ? `. ${m.error}` : ""}${old ? ". It may have arrived: check the conversation before you retry" : ""}` : queued ? (m.deliver === "followUp" ? "Queued until it finishes" : "Waiting for the current step") : idle ? (m.busy ? "Not run: the session stopped first" : "Received, but not in the conversation yet") : "Waiting for the session to take it…";
		if (blocked) return h("div.item.user", {}, h("div.bubble", {}, m.text, ...m.files.map((f) => h("div.note", {}, f.name))), h("div.note", {}, status));
		return h(`div.item.user${failed ? ".failed" : ""}`, {},
			h("div.bubble", {}, m.text, ...m.files.map((f) => h("div.note", {}, f.name))),
			h(`div.note${failed ? ".error" : ""}`, {}, status),
			failed || idle ? h("div.actions", {},
				h("button", { onclick: () => { if (m.state !== "unsure") { m.rid = newId(); m.tried = Date.now(); } deliver(m); } }, failed ? "Retry" : "Send again"),
				h("button", { onclick: () => { $("text").value = [m.text, $("text").value].filter(Boolean).join("\n"); drop(m); saveDraft(); grow(); renderSend(); } }, "Edit"),
				h("button", { onclick: () => drop(m) }, failed ? "Delete" : "Dismiss")) : null);
	});
	const queued = S.queue.filter((q) => !S.outbox.some((m) => sameRid(q?.rid, m.rid))).map((q) => str(q?.text)).filter(Boolean);
	$("outbox").replaceChildren(...queued.map((q) => h("div.item.user", {}, h("div.bubble", {}, q), h("div.note", {}, "Queued"))), ...mine);
	$("older").hidden = !S.more;
}
$("stop").onclick = async () => {
	const me = S;
	me.stopping = true;
	renderInfo();
	try { await rpc(me.sid, "stop"); } catch (error) { toast(`Could not stop. ${error.message}.`); }
	// normally cleared by the state change; do not leave the button dead if that never comes
	setTimeout(() => { me.stopping = false; if (S === me) renderInfo(); }, 5000);
};
$("deliver").onclick = (e) => { const d = e.target.dataset?.deliver; if (d) { S.deliver = d; renderInfo(); } };

/* files */
$("attach").onclick = () => $("file").click();
$("file").onchange = () => { addFiles($("file").files); $("file").value = ""; };
$("text").addEventListener("paste", (e) => { if (e.clipboardData?.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } });
function addFiles(list) {
	for (const blob of [...list]) {
		const file = { name: blob.name || "image.png", blob, url: /^image\/(png|jpeg|webp|gif)$/.test(blob.type) ? URL.createObjectURL(blob) : null };
		S.files.push(file);
		upload(file);
	}
}
/** Camera photos are re-encoded: smaller, readable by models (HEIC is not), and without location data. */
async function shrink(blob) {
	if (!/^image\/(jpeg|webp|hei[cf])$/.test(blob.type)) return null;
	try {
		const bitmap = await createImageBitmap(blob), scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
		const canvas = h("canvas", { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
		canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
	} catch { return null; }
}
async function upload(file) {
	const me = S;
	file.state = "uploading";
	renderFiles();
	try {
		const small = await shrink(file.blob);
		if (small) file.name = file.name.replace(/\.[^.]*$/, "") + ".jpg";
		const body = small ?? file.blob;
		if (body.size > 20 * 1024 * 1024) throw new ApiError("Over 20 MB", 413, true);
		const data = await api("POST", `/api/s/${encodeURIComponent(me.sid)}/upload`, body, { raw: true, timeout: 120000, headers: { "X-Filename": encodeURIComponent(file.name) } });
		if (!data.path) throw new ApiError("No path returned", 200, true);
		file.path = data.path;
		// the computer stores uploads under random names; remember what this phone called them
		store.set("names", Object.fromEntries([...Object.entries(store.get("names") ?? {}), [base(data.path), file.name]].slice(-200)));
		file.state = "ready";
	} catch (error) { file.state = "failed"; file.error = error.message; }
	if (S === me) renderFiles();
}
function renderFiles() {
	$("chips").hidden = !S.files.length;
	$("chips").replaceChildren(...S.files.map((f) => h(`div.file${f.state === "failed" ? ".bad" : ""}`, {},
		f.url && h("img", { src: f.url, alt: "" }),
		h("span", {}, f.state === "uploading" ? `Uploading ${f.name}` : f.state === "failed" ? `${f.name}: ${f.error}` : f.name),
		f.state === "failed" && h("button", { onclick: () => upload(f) }, "Retry"),
		h("button", { "aria-label": `Remove ${f.name}`, onclick: () => { if (f.url) URL.revokeObjectURL(f.url); S.files = S.files.filter((x) => x !== f); renderFiles(); } }, "✕"))));
	renderSend();
}

/* composer text and suggestions */
const text = $("text"), fine = matchMedia("(pointer:fine)");
function grow() { text.style.height = "auto"; text.style.height = `${text.scrollHeight + 2}px`; }
text.addEventListener("input", () => { grow(); renderSend(); saveDraft(); suggest(); });
text.addEventListener("click", () => suggest());
text.addEventListener("keydown", (e) => {
	const options = [...$("suggest").children].filter((n) => n.tagName === "BUTTON");
	if (options.length && !e.isComposing) {
		const at = options.findIndex((o) => o.getAttribute("aria-selected") === "true");
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			options.forEach((o) => o.setAttribute("aria-selected", "false"));
			const next = options[(at + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length];
			next.setAttribute("aria-selected", "true");
			return next.scrollIntoView({ block: "nearest" });
		}
		if (e.key === "Tab" || (e.key === "Enter" && fine.matches && !e.shiftKey)) { e.preventDefault(); return options[Math.max(at, 0)].click(); }
		if (e.key === "Escape") return hideSuggest();
	}
	// touch keyboards have no shift+enter, so there Enter is a new line and the button sends
	if (e.key === "Enter" && !e.isComposing && !e.shiftKey && (fine.matches || e.ctrlKey || e.metaKey)) { e.preventDefault(); $("send").click(); }
});
let suggestSerial = 0, suggestTimer = 0;
function hideSuggest() { suggestSerial++; clearTimeout(suggestTimer); $("suggest").hidden = true; $("suggest").replaceChildren(); }
function suggest() {
	const serial = ++suggestSerial, me = S, before = text.value.slice(0, text.selectionStart);
	clearTimeout(suggestTimer);
	const slash = before.match(/^\/([\w:.-]*)$/), at = before.match(/(?:^|\s)@([^\s@"]*)$/);
	if (!slash && !at) return hideSuggest();
	const show = (rows, none) => {
		if (serial !== suggestSerial || S !== me) return;
		const nodes = rows.map((r, i) => h("button", {
			type: "button", role: "option", "aria-selected": String(i === 0), onpointerdown: (e) => e.preventDefault(), // keep the keyboard open
			onclick: () => {
				const start = before.length - (slash ? slash[0].length : at[1].length + 1);
				text.setRangeText(r.insert, start, before.length, "end");
				text.focus(); grow(); renderSend(); saveDraft(); suggest();
			},
		}, r.label, r.detail && h("small", {}, r.detail)));
		$("suggest").replaceChildren(...(nodes.length ? nodes : [h("p.empty", {}, none)]));
		$("suggest").hidden = false;
		$("suggest").scrollTop = 0;
	};
	suggestTimer = setTimeout(async () => {
		try {
			if (slash) {
				me.commands ??= await rpc(me.sid, "listCommands").then((d) => array(d.commands ?? d).map((c) => (typeof c === "string" ? { name: c } : c)));
				const q = slash[1].toLowerCase(), name = (c) => str(c.name).replace(/^\//, "");
				const hits = me.commands.filter((c) => name(c).toLowerCase().includes(q)).sort((a, b) => name(b).toLowerCase().startsWith(q) - name(a).toLowerCase().startsWith(q));
				show(hits.map((c) => ({ label: `/${name(c)}`, detail: str(c.description), insert: `/${name(c)} ` })), "No such command on the phone");
			} else {
				const data = await rpc(me.sid, "complete", { query: at[1] });
				const paths = array(data.items ?? data.paths ?? data.files ?? data).map((p) => str(p?.path ?? p?.value ?? p)).filter(Boolean);
				show(paths.map((p) => ({ label: p, insert: (/\s/.test(p) ? `@"${p}"` : `@${p}`) + (p.endsWith("/") && !/\s/.test(p) ? "" : " ") })), "No matching files");
			}
		} catch (error) { show([], error.message); }
	}, slash ? 0 : 120);
}

/* ───────── questions from the agent ───────── */

const TAP_GUARD_MS = 800;
function renderAsk() {
	const box = $("ask"), dialog = S.dialogs[0], me = S;
	renderOutbox();
	box.hidden = !dialog;
	if (!dialog) { box.replaceChildren(); box.dialog = null; return; }
	const count = S.dialogs.length > 1 ? `1 of ${S.dialogs.length} questions` : null;
	if (box.dialog === dialog.id) { box.querySelector(".count").textContent = count ?? ""; return; } // keep typed text
	box.dialog = dialog.id;
	// A tap already on its way to what was here before must not answer. The options are dimmed meanwhile.
	const readyAt = Date.now() + TAP_GUARD_MS;
	box.classList.add("fresh");
	setTimeout(() => { if (box.dialog === dialog.id) box.classList.remove("fresh"); }, TAP_GUARD_MS);
	const error = h("p.error", { role: "alert", hidden: true });
	const answer = async (value) => {
		if (Date.now() < readyAt) return;
		const buttons = [...box.querySelectorAll("button")];
		buttons.forEach((b) => { b.disabled = true; });
		error.hidden = true;
		try {
			await rpc(me.sid, "answer", { dialogId: dialog.id, value });
			me.dialogs = me.dialogs.filter((d) => d.id !== dialog.id);
			if (S === me) follow(renderAsk);
		} catch (e) {
			error.textContent = `${e.definite ? "Not accepted" : "Not confirmed"}. ${e.message}.`;
			error.hidden = false;
			buttons.forEach((b) => { b.disabled = false; });
		}
	};
	let choices;
	if (dialog.local) choices = h("p.note", {}, "Answer this one on the computer.");
	else if (dialog.kind === "input") {
		const field = h("input", { "aria-label": str(dialog.title) });
		choices = h("form.choices", { onsubmit: (e) => { e.preventDefault(); answer(field.value); } }, field, h("button.primary", {}, "Send answer"));
	} else {
		const options = dialog.kind === "confirm" ? [["Yes", true], ["No", false]] : array(dialog.options).map((o) => [str(o?.label ?? o), o?.value ?? o]).filter(([label]) => !/^bypass\b/i.test(label));
		choices = options.length ? h("div.choices", {}, ...options.map(([label, value]) => h("button", { onclick: () => answer(value) }, label))) : h("p.note", {}, "This one can only be answered on the computer.");
	}
	box.replaceChildren(h("div.note.count", {}, count ?? ""), h("h2", {}, str(dialog.title)), ...(dialog.detail ? [h("pre.wrap", {}, str(dialog.detail))] : []), choices, error);
	box.scrollTop = 0;
}

/* ───────── sheets ───────── */

const sheet = $("sheet");
let sheetSerial = 0;
function openSheet(title, ...content) {
	sheetSerial++;
	$("sheetTitle").textContent = title;
	$("sheetBody").replaceChildren(...content);
	if (!sheet.open) sheet.showModal();
	$("sheetBody").scrollTop = 0;
	return sheetSerial;
}
const closeSheet = () => { sheetSerial++; if (sheet.open) sheet.close(); };
$("sheetClose").onclick = closeSheet;
sheet.addEventListener("close", () => { sheetSerial++; document.body.append($("toast")); });
sheet.addEventListener("click", (e) => { if (e.target === sheet) closeSheet(); });
let toastTimer;
function toast(message) {
	(sheet.open ? sheet : document.body).append($("toast")); // an open sheet covers everything outside it
	$("toast").textContent = message;
	$("toast").hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}
$("toast").onclick = () => { $("toast").hidden = true; };
const option = (label, detail, onclick, props = {}) => h("button.option", { onclick, ...props }, label, detail && h("small", {}, detail));
/** Run an action from a sheet; the sheet closes only if it worked. */
async function act(sid, op, params, failure) {
	const serial = sheetSerial, body = $("sheetBody");
	body.classList.add("busy");
	try {
		const data = await rpc(sid, op, params);
		if (serial === sheetSerial) closeSheet();
		return data;
	} catch (error) { toast(`${failure}. ${error.message}.`); return null; } finally { body.classList.remove("busy"); }
}
/** Open a sheet that loads its content, with a retry when that fails. */
async function loadSheet(title, load, render) {
	const serial = openSheet(title, h("p.empty", {}, "Loading…"));
	try {
		const data = await load();
		if (serial === sheetSerial) $("sheetBody").replaceChildren(...render(data));
	} catch (error) {
		if (serial === sheetSerial) $("sheetBody").replaceChildren(h("p.error", {}, `${error.message}.`), h("button", { onclick: () => loadSheet(title, load, render) }, "Try again"));
	}
}

$("mode").onclick = () => {
	const sid = S.sid, now = S.info?.mode;
	openSheet("Permission mode", ...Object.entries(MODES).map(([mode, [label, detail]]) =>
		option(label, detail, () => act(sid, "setMode", { mode }, "Mode not changed"), { "aria-pressed": String(mode === now) })));
};
$("model").onclick = () => {
	const sid = S.sid, info = S.info, now = typeof info?.model === "object" ? `${info.model?.provider}/${info.model?.id}` : str(info?.model);
	loadSheet("Model", () => rpc(sid, "listModels"), (data) => {
		const isNow = (m) => m.current ?? (now === `${m.provider}/${m.id}` || now === m.id);
		const models = array(data.models ?? data).sort((a, b) => isNow(b) - isNow(a) || !!b.scoped - !!a.scoped), list = h("div");
		const draw = (q) => {
			const hits = models.filter((m) => `${m.provider}/${m.id} ${str(m.name)}`.toLowerCase().includes(q));
			list.replaceChildren(...hits.slice(0, 50).map((m) =>
				option(str(m.name) || str(m.id), `${str(m.provider)}/${str(m.id)}`, () => act(sid, "setModel", { provider: m.provider, id: m.id }, "Model not changed"), { "aria-pressed": String(isNow(m)) })),
				...(hits.length > 50 ? [h("p.muted", {}, `${hits.length - 50} more. Search to find them.`)] : hits.length ? [] : [h("p.empty", {}, models.length ? "No match." : "No models are set up.")]));
		};
		draw("");
		const search = models.length > 8 ? h("input", { type: "search", placeholder: "Search models", "aria-label": "Search models", oninput: (e) => draw(e.target.value.trim().toLowerCase()) }) : null;
		const level = data.thinking ?? info?.thinking;
		const thinking = h("details.fold", {}, h("summary", {}, h("b", {}, "Thinking"), h("span.arg", {}, level ? str(level) : "Choose")), h("div.body", {}, ...array(data.thinkingLevels ?? LEVELS).map((l) =>
			option(str(l), null, () => act(sid, "setThinking", { level: l }, "Thinking level not changed"), { "aria-pressed": String(l === level) }))));
		return [thinking, search, list].filter(Boolean);
	});
};
$("openMenu").onclick = () => {
	const sid = S.sid, info = S.info;
	openSheet("Session",
		option("View changes", "Uncommitted changes in this folder", () => showDiff(sid)),
		option("Rename", null, () => {
			const field = h("input", { maxlength: "100", "aria-label": "Session name" });
			field.value = str(info?.name);
			openSheet("Rename session", h("form", { onsubmit: (e) => { e.preventDefault(); if (field.value.trim()) act(sid, "rename", { name: field.value.trim() }, "Not renamed"); } }, field, h("button.primary", {}, "Rename")));
			field.focus();
		}),
		option("Compact", "Summarise the conversation to free up context", () => act(sid, "compact", {}, "Not compacted")),
		option("New conversation", "Clear the context in this session. The old one stays saved on the computer.", () => act(sid, "newSession", {}, "Not started")),
		h("p.muted", {}, str(info?.cwd)));
};
const showDiff = (sid) => loadSheet("Changes", () => rpc(sid, "diff", {}, { timeout: 30000 }), (data) => {
	const text = str(data.diff ?? data);
	if (!text.trim() || text === "{}") return [h("p.empty", {}, "No uncommitted changes.")];
	const parts = text.split(/^(?=diff --git )/m).filter((p) => p.trim());
	const files = parts.map((part) => {
		const name = part.match(/^\+\+\+ (?:b\/)?([^\t\n]+)/m)?.[1], from = part.match(/^--- (?:a\/)?([^\t\n]+)/m)?.[1];
		const title = name && name !== "/dev/null" ? name : from ?? part.split("\n", 1)[0].replace(/^diff --git a\/.* b\//, "");
		const start = part.search(/^@@/m), body = start < 0 ? part : part.slice(start);
		const count = (sign) => (start < 0 ? 0 : body.split("\n").filter((l) => l[0] === sign).length);
		const box = h("details.fold", {}, h("summary", {}, h("b", {}, title), " ", h("span.add", {}, `+${count("+")}`), " ", h("span.del", {}, `−${count("-")}`)));
		const fill = () => { if (box.open && box.children.length === 1) box.append(diffPre(body.replace(/\n$/, ""))); };
		box.addEventListener("toggle", fill);
		if (parts.length === 1) { box.open = true; fill(); }
		return box;
	});
	return [data.truncated && h("p.muted", {}, "Large diff: only the first 500 KB is shown."), h("p.muted", {}, `${parts.length} file${parts.length > 1 ? "s" : ""} changed`), ...files].filter(Boolean);
});

$("openNew").onclick = () => loadSheet("New session", () => api("GET", "/api/folders"), (data) => {
	const folders = array(data.folders ?? data).map((f) => str(f?.cwd ?? f?.path ?? f)).filter(Boolean);
	if (!folders.length) return [h("p.empty", {}, "Run oppi once in a folder on your computer. It will then be listed here.")];
	let cwd = folders.length === 1 ? folders[0] : null, startId = newId();
	const error = h("p.error", { role: "alert", hidden: true }), start = h("button.primary", { disabled: !cwd }, "Start session");
	const prompt = h("textarea", { id: "firstPrompt", rows: "3", placeholder: "What should it do?", oninput: () => store.set("first", prompt.value || null) });
	prompt.value = str(store.get("first"));
	const buttons = folders.map((f) => {
		const b = option(base(f), f, () => { cwd = f; buttons.forEach((x) => x.setAttribute("aria-pressed", String(x === b))); start.disabled = false; }, { type: "button", "aria-pressed": String(f === cwd) });
		return b;
	});
	return [h("form", {
		onsubmit: async (e) => {
			e.preventDefault();
			const serial = sheetSerial, first = prompt.value.trim();
			let opened = null;
			// The first message goes through the outbox like any other, so it is never lost: the session
			// may ask something before it takes it, or refuse it.
			const open = (sid) => {
				if (opened) return;
				opened = sid;
				starting = null;
				store.set("first", null);
				store.set("mine", [...array(store.get("mine")), sid].slice(-100));
				const here = serial === sheetSerial;
				if (first && here) store.set(`out.${sid}`, { at: Date.now(), messages: [{ rid: newId(), op: isCommand(first) ? "command" : "send", text: first, files: [], deliver: "steer", at: Date.now(), state: "new" }] });
				else if (first) store.set(`draft.${sid}`, { at: Date.now(), text: first }); // the reader closed this sheet
				if (here) location.hash = `s=${encodeURIComponent(sid)}`; // routing closes the sheet
				else toast("The new session has started.");
			};
			const mine = starting = { cwd, known: new Set(sessions.keys()), open };
			start.disabled = true; start.textContent = "Starting…"; error.hidden = true;
			try {
				const data = await api("POST", "/api/start", { cwd, rid: startId }, { timeout: 40000 });
				if (data.sid) open(data.sid);
			} catch (e2) {
				if (opened) return;
				if (e2.status) startId = newId(); // answered, so that attempt is over; with no answer the same id cannot start two
				error.textContent = e2.definite ? `${e2.message}` : `${e2.message}. ${e2.status ? "Check the list before you try again." : "Trying again is safe for 10 minutes."}`;
				error.hidden = false; start.disabled = false; start.textContent = "Start session";
			} finally { if (starting === mine) starting = null; }
		},
	}, h("h3", {}, "Folder"), ...buttons, h("label", { for: "firstPrompt" }, "First message (optional)"), prompt, error, start)];
});

$("openSettings").onclick = () => {
	const name = h("p", {}, str(store.get("name")) || "This phone");
	const theme = store.get("theme") ?? "system";
	const serial = openSheet("Settings", h("h3", {}, "This device"), name,
		h("h3", {}, "Appearance"), ...[["system", "Match phone"], ["light", "Light"], ["dark", "Dark"]].map(([value, label]) =>
			option(label, null, () => { store.set("theme", value === "system" ? null : value); applyTheme(); closeSheet(); }, { "aria-pressed": String(value === theme) })),
		h("h3", {}, "Access"),
		option("Sign out", "Removes this phone's access. Pair again to come back.", async () => {
			const used = token;
			let warn = null;
			try { await api("POST", "/api/logout"); } catch (error) { if (error.status !== 401) warn = "Signed out here, but the computer did not confirm. Run “oppi remote devices” there and revoke this phone."; }
			signedOut(warn, used);
		}, { class: "option danger" }));
	api("GET", "/api/me").then((me) => { if (serial === sheetSerial) name.textContent = str(me.name ?? me.device?.name) || name.textContent; }).catch(() => {});
};

/* ───────── pairing, routing, startup ───────── */

/** `used` guards against a late 401 for an old token signing out a new one. */
function signedOut(message, used = token) {
	if (used !== token) return;
	closeSession(); closeSheet();
	listStream?.stop();
	listStream = null;
	sessions.clear(); listLoaded = false; listSerial++;
	token = null;
	for (const key of store.keys()) if (key !== "theme" && key !== "name") store.set(key, null);
	if (location.hash) history.replaceState(null, "", location.pathname);
	showPair(message);
}
function show(id) { for (const s of ["pair", "home", "chat"]) $(s).hidden = s !== id; }
let pairCode = "";
function showPair(message) {
	show("pair");
	document.title = "oppi remote";
	$("pairCode").value = pairCode;
	$("pairName").value ||= str(store.get("name")) || (/iPhone|iPad|Android/.exec(navigator.userAgent)?.[0] ?? "Browser");
	$("pairError").hidden = !message;
	$("pairError").textContent = message ?? "";
}
$("pairForm").onsubmit = async (e) => {
	e.preventDefault();
	const name = $("pairName").value.trim();
	$("pairGo").disabled = true;
	$("pairError").hidden = true;
	try {
		const data = await api("POST", "/api/pair", { code: $("pairCode").value.trim(), name });
		if (!data.token) throw new ApiError("The computer sent no token", 200, true);
		token = data.token;
		pairCode = "";
		store.set("token", token); store.set("name", name);
		route();
	} catch (error) {
		$("pairError").textContent = `${error.message}.${error.definite ? " Get a new code with “oppi remote pair”." : " Check that the computer is on and try again."}`;
		$("pairError").hidden = false;
	} finally { $("pairGo").disabled = false; }
};
function startList() {
	if (listStream) return;
	const refresh = () => loadList().catch((e) => { if (e.status !== 401 && !listLoaded) { banner("homeBanner", `${e.message}.`); listStream?.kick(); } });
	listStream = new Stream(() => "/api/events",
		(m) => { if (Array.isArray(m.sessions)) { listSerial++; setList(m.sessions); } else refresh(); },
		(status) => {
			banner("homeBanner", status === "live" ? null : downText(listSeen));
			if (status === "live") refresh();
		});
}
function route() {
	const params = new URLSearchParams(location.hash.slice(1));
	if (params.has("pair")) {
		pairCode = params.get("pair");
		history.replaceState(null, "", location.pathname); // keep the code out of history
	}
	closeSheet();
	if (!token) return showPair();
	const sid = params.get("s");
	startList();
	if (sid) { if (S?.sid !== sid) { show("chat"); openSession(sid); toEnd(); } }
	else { closeSession(); show("home"); renderList(); }
}
$("back").onclick = () => { location.hash = ""; };
$("homeBanner").lastElementChild.onclick = () => listStream?.kick(true);
$("chatBanner").lastElementChild.onclick = () => S?.stream.kick(true);
const wake = (force) => { listStream?.kick(force); S?.stream.kick(force); };
document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });
addEventListener("pageshow", (e) => { if (e.persisted) wake(true); });
addEventListener("online", () => wake(true));
addEventListener("offline", () => { if (token) { banner("homeBanner", downText(listSeen)); if (S) banner("chatBanner", downText(S.seen)); } });
addEventListener("hashchange", route);
addEventListener("storage", (e) => { if (e.key === "oppi.token") location.reload(); }); // paired or signed out in another tab
function applyTheme() {
	const theme = store.get("theme");
	if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
	else delete document.documentElement.dataset.theme;
}
// iOS lays the keyboard over the page; size the page to what is visible so the composer stays in view
if (window.visualViewport) {
	const fit = () => {
		if (visualViewport.scale > 1.01) return; // zoomed by the reader
		const stick = S && atEnd();
		document.body.style.height = `${visualViewport.height}px`;
		scrollTo(0, 0);
		if (stick) toEnd();
	};
	visualViewport.addEventListener("resize", fit);
}
applyTheme();
route();
