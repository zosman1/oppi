// Requests a phone may send to a session. Everything is rebuilt field by field; unknown input never reaches the bridge.
import { cleanText } from "./state.mjs";

export class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}
const bad = (message) => {
	throw new HttpError(400, message);
};

const ID = /^[\x21-\x7e]{1,512}$/; // the ids of tool calls come from model providers
export const RID = /^[A-Za-z0-9_-]{8,64}$/;
const MODES = ["auto", "default", "accept-edits", "plan"]; // bypass can only be chosen at the computer

const text = (v, field, max, { empty = false } = {}) => {
	if (typeof v !== "string" || v.length > max || v.includes("\0") || (!empty && !v.trim())) bad(`${field} must be text of at most ${max} characters`);
	return v;
};
const id = (v, field) => (typeof v === "string" && ID.test(v) ? v : bad(`${field} is not valid`));
const oneOf = (v, field, values) => (values.includes(v) ? v : bad(`${field} must be one of: ${values.join(", ")}`));

const OPS = {
	send: (b, { uploaded }) => {
		const files = b.files ?? [];
		if (!Array.isArray(files) || files.length > 10) bad("files must be a list of at most 10 uploads");
		for (const f of files) if (typeof f !== "string" || !uploaded(f)) bad("files may only name this session's uploads");
		return { text: text(b.text, "text", 100_000, { empty: files.length > 0 }), files, deliver: oneOf(b.deliver ?? "followUp", "deliver", ["steer", "followUp"]) };
	},
	stop: () => ({}),
	answer: (b) => {
		const ok = b.value === null || typeof b.value === "boolean" || Number.isFinite(b.value) || (typeof b.value === "string" && b.value.length <= 100_000);
		return { dialogId: id(b.dialogId, "dialogId"), value: ok ? b.value : bad("value is not valid") };
	},
	setMode: (b) => ({ mode: oneOf(b.mode, "mode", MODES) }),
	setModel: (b) => ({ provider: text(b.provider, "provider", 200), id: text(b.id, "id", 300) }),
	setThinking: (b) => ({ level: typeof b.level === "string" && /^[a-z]{1,16}$/.test(b.level) ? b.level : bad("level is not valid") }),
	listModels: () => ({}),
	listCommands: () => ({}),
	command: (b) => ({ text: /^\/[a-z]/i.test(text(b.text, "text", 10_000)) ? b.text : bad("a command starts with /") }),
	compact: () => ({}),
	newSession: () => ({}),
	rename: (b) => ({ name: cleanText(text(b.name, "name", 400), 200) || bad("name must be text") }),
	complete: (b) => {
		const query = text(b.query ?? "", "query", 500, { empty: true });
		if (/^[/~]/.test(query) || query.split(/[/\\]/).includes("..")) bad("only files in the session's folder can be completed");
		return { query };
	},
	diff: () => ({}),
	history: (b) => ({
		...(b.beforeId == null ? {} : { beforeId: id(b.beforeId, "beforeId") }),
		limit: b.limit === undefined ? 100 : Number.isInteger(b.limit) && b.limit > 0 && b.limit <= 200 ? b.limit : bad("limit must be 1-200"),
	}),
};

/** {op, rid, args} or a 400. */
export function parseRpc(body, context) {
	const rid = typeof body.rid === "string" && RID.test(body.rid) ? body.rid : bad("rid must be 8-64 letters, digits, - or _");
	const op = typeof body.op === "string" && Object.hasOwn(OPS, body.op) ? body.op : bad("unknown op");
	return { op, rid, args: OPS[op](body, context) };
}
