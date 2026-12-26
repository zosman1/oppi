/**
 * Permission modes and plan mode for Pi, in the style of Claude Code.
 *
 * THIS IS A GUARD AGAINST MISTAKES, NOT A SANDBOX AND NOT SECURITY. It inspects tool calls before they
 * run; it does not confine the processes they start. An approved command can do anything you can,
 * "read-only" programs still honour their own configuration (git config, PATH, RIPGREP_CONFIG_PATH),
 * an extension loaded after this one can rewrite a call's arguments, and a file can change between the
 * check and the use. For isolation, run the agent in a container or VM.
 *
 * Modes:
 *   auto          the interactive default: edits and ordinary commands just run; only clearly
 *                 destructive or outward-facing actions ask (recursive delete outside the workspace or
 *                 of its root or your home, a shell command overwriting files outside it, force push,
 *                 git reset --hard or clean -f, formatting disks, sudo, curl | sh, publishing packages).
 *                 The edit and write tools never ask.
 *   default       reads inside the workspace run; edit/write ask; bash runs only if every segment is
 *                 on a strict read-only allowlist, else asks; other tools ask
 *   accept-edits  default, plus edit/write inside the workspace
 *   plan          read-only; everything else is blocked until the plan is approved with exit_plan
 *   bypass        no checks
 * In default, accept-edits and plan, writes to .git/, .pi/, Pi's own directory and shell startup files
 * always ask. Pi's codemode and tool_search run in every mode (the calls they make are checked), as
 * does todo, which only changes a list on screen.
 *
 * Only the TUI is guarded unless asked. Print, JSON and RPC runs do nothing at all (auto must not get in
 * the way of unattended runs) unless --permission-mode is given, or, for RPC, OPPI_PERMISSION_MODE.
 * Choose a mode with --permission-mode <mode>, OPPI_PERMISSION_MODE, /permissions, /plan or ctrl+alt+p
 * (cycles the modes, without bypass). The mode is never read from files in the repository. It is saved
 * with the session: continuing one brings back a stricter mode than you would get otherwise, never a looser
 * one (whoever wrote the session file), and never bypass. The flag and the variable win over it. Without a UI, whatever would
 * have asked is blocked. Commands you type yourself with ! are not checked.
 *
 * Other extensions (remote control, keys) take part through pi.events:
 *   oppi:dialog {id, kind, title, detail, options, resolve(value)}   a question is waiting; resolve returns
 *                                                                    false if it was already answered or closed
 *   oppi:dialog_end {id}                                             it was answered or closed
 *   oppi:mode {mode}                                                 at session start and on every change
 *   oppi:set-mode {mode, done(ok, error)}                            sent to us; bypass is refused
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, decodeKittyPrintable, isKeyRelease, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";

export const MODES = ["auto", "default", "accept-edits", "plan", "bypass"] as const;
export type Mode = (typeof MODES)[number];

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** The absolute path Pi's file tools would open (mirrors their normalizePath + resolve). */
export function toolPath(input: string, cwd: string): string {
	let path = input.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = join(homedir(), path.slice(2));
	else if (path.startsWith("file://")) path = fileURLToPath(path);
	return resolve(cwd, path);
}

/**
 * Follow every symlink in an absolute path, component by component and in order (so `link/..` means
 * what it means to the kernel), including dangling links. Components that do not exist are kept.
 */
export function physicalPath(path: string): string {
	const separators = process.platform === "win32" ? /[\\/]+/ : /\/+/;
	let current = parse(path).root;
	const rest = path.slice(current.length).split(separators);
	let links = 0;
	while (rest.length) {
		const part = rest.shift() as string;
		if (part === "" || part === ".") continue;
		if (part === "..") {
			current = dirname(current);
			continue;
		}
		const next = join(current, part);
		let isLink = false;
		try {
			isLink = lstatSync(next).isSymbolicLink();
		} catch (error: any) {
			if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
			// nothing exists below what does not exist
			if (!rest.includes("..")) return join(next, ...rest);
		}
		if (!isLink) {
			current = next;
			continue;
		}
		if (++links > 40) throw new Error("too many symbolic links");
		const target = readlinkSync(next);
		if (isAbsolute(target)) current = parse(target).root;
		rest.unshift(...target.slice(isAbsolute(target) ? current.length : 0).split(separators));
	}
	return current;
}

function within(dir: string, path: string): boolean {
	const rel = relative(dir, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const SHELL_FILES = new Set(
	".bashrc .bash_profile .bash_login .bash_logout .bash_aliases .profile .zshrc .zshenv .zprofile .zlogin .zlogout .kshrc .cshrc .tcshrc config.fish".split(" "),
);

/** .git/, .pi/ (the project's or ~/.pi), a relocated Pi directory, or a shell startup file. */
export function isProtected(path: string): boolean {
	const parts = path.toLowerCase().split(/[\\/]+/);
	if (parts.includes(".git") || parts.includes(".pi") || SHELL_FILES.has(basename(path).toLowerCase())) return true;
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	return !!agentDir && within(resolve(agentDir), path);
}

interface Target {
	real: string;
	inside: boolean;
	protected: boolean;
}

/** Where a file tool's `path` argument really leads. */
export function resolveTarget(input: string, cwd: string, forRead = false): Target {
	const absolute = toolPath(input, cwd);
	const candidates = [absolute];
	if (forRead && !existsSync(absolute)) {
		// Pi's read retries macOS file name variants; check whichever of them it could open.
		const nfd = absolute.normalize("NFD");
		for (const variant of [absolute.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, absolute.replace(/'/g, "\u2019"), nfd.replace(/'/g, "\u2019")])
			if (variant !== absolute && existsSync(variant)) candidates.push(variant);
	}
	const workspace = physicalPath(resolve(cwd));
	const reals = candidates.map(physicalPath);
	const outside = reals.find((real) => !within(workspace, real));
	return {
		real: outside ?? reals[reals.length - 1],
		inside: outside === undefined,
		protected: [...candidates, ...reals].some(isProtected),
	};
}

// ---------------------------------------------------------------------------------------------
// Bash: a strict allowlist. Anything it does not positively understand is "not read-only".
// ---------------------------------------------------------------------------------------------

interface Word {
	text: string;
	/** starts with an unquoted ~, which the shell expands */
	tilde: boolean;
	/** has an unquoted * or ?, which stay in the text as they are */
	glob?: boolean;
}
/** `mixed`: joined to a neighbour by | or ||, so a cd in it may not happen */
type Segment = Word[] & { mixed?: boolean };

/** Split into segments (at ; && || | newline) of words. Returns a string: why it cannot be judged. */
export function tokenize(command: string): Segment[] | string {
	const segments: Segment[] = [];
	let words: Segment = [];
	let word: Word | undefined;
	/** the word has a quoted * or ?, which would look like a pattern in its text */
	let starred = false;
	let mixed = false;
	const add = (text: string, quoted = false) => {
		word ??= { text: "", tilde: false };
		word.text += text;
		if (quoted && /[*?]/.test(text)) starred = true;
	};
	const endWord = () => {
		if (starred && word?.glob) mixed = true;
		starred = false;
		if (word) words.push(word);
		word = undefined;
	};
	const endSegment = () => {
		endWord();
		if (words.length) segments.push(words);
		words = [];
	};
	if (/[\x00-\x08\x0b-\x1f\x7f]/.test(command)) return "control characters";
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (c === " " || c === "\t") endWord();
		else if (c === "'") {
			const end = command.indexOf("'", i + 1);
			if (end < 0) return "unterminated quote";
			add(command.slice(i + 1, end), true);
			i = end;
		} else if (c === '"') {
			add("");
			let closed = false;
			for (i++; i < command.length; i++) {
				const d = command[i];
				if (d === '"') {
					closed = true;
					break;
				}
				if (d === "$" || d === "`") return "expansion";
				if (d === "\\" && '$`"\\\n'.includes(command[i + 1] ?? "x")) {
					if (command[i + 1] === "\n") return "line continuation";
					add(command[++i], true);
				} else add(d, true);
			}
			if (!closed) return "unterminated quote";
		} else if (c === "\\") {
			const next = command[i + 1];
			if (next === undefined || next === "\n") return "line continuation";
			add(next, true);
			i++;
		} else if (c === ";" || c === "\n") endSegment();
		else if (c === "|") {
			words.mixed = true;
			endSegment();
			words.mixed = true;
			if (command[i + 1] === "|") i++;
		} else if (c === "&") {
			if (command[i + 1] !== "&") return "background job";
			endSegment();
			i++;
		} else if (c === ">" || ((c === "1" || c === "2") && !word && command[i + 1] === ">")) {
			const redirect = /^(?:2>&1|[12]?>[ \t]*\/dev\/null)(?=$|[ \t\n;|&])/.exec(command.slice(i))?.[0];
			if (!redirect) return "redirect";
			endWord();
			i += redirect.length - 1;
		} else if (c === "*" || c === "?") {
			add(c);
			(word as Word).glob = true;
		} else if ("$`(){}<[".includes(c)) return `shell syntax "${c}"`;
		else if (c === "#" && !word) return "comment";
		else {
			if (c === "~" && !word) word = { text: "", tilde: true };
			add(c);
		}
	}
	endSegment();
	return mixed ? "quoted and unquoted patterns in one word" : segments;
}

interface Spec {
	/** short options without a value */
	s?: string;
	/** short options whose value may be attached (-n5, -d,) */
	v?: string;
	/** long options, without the dashes */
	l?: string;
	/** accepts -<number> */
	num?: boolean;
}

const COMMANDS: Record<string, Spec> = {
	ls: { s: "1laAhtrSRFdispgGoncuUvxmqQbBXfLk", l: "all almost-all human-readable recursive classify directory sort time color group-directories-first" },
	cat: { s: "AbeEnstTuv", l: "number number-nonblank show-all squeeze-blank" },
	head: { s: "qvz", v: "nc", l: "lines bytes quiet verbose", num: true },
	tail: { s: "qvzf", v: "nc", l: "lines bytes quiet verbose follow", num: true },
	wc: { s: "clmwL", l: "bytes lines words chars max-line-length" },
	grep: {
		s: "rinlLcvwxsHhoEFGPqzaIbZT",
		v: "eABCmf",
		l: "recursive ignore-case line-number files-with-matches files-without-match count invert-match word-regexp line-regexp only-matching extended-regexp fixed-strings perl-regexp regexp include exclude exclude-dir color colour context after-context before-context max-count with-filename no-filename quiet no-messages null",
		num: true,
	},
	rg: {
		s: "inlcvwxsSFoqNHIUuaPp.0",
		v: "eABCmgtTdfMEjr",
		l: "ignore-case smart-case case-sensitive line-number no-line-number files files-with-matches files-without-match count count-matches invert-match word-regexp line-regexp fixed-strings only-matching regexp glob iglob type type-not max-depth max-count context after-context before-context hidden no-ignore no-ignore-vcs multiline json color heading no-heading sort sortr stats trim vimgrep column max-columns with-filename no-filename no-messages pcre2 unrestricted",
	},
	stat: { s: "t", v: "c", l: "format terse printf" },
	file: { s: "bihkNr0", l: "brief mime mime-type" },
	du: { s: "shakmbcxSl", v: "dB", l: "summarize human-readable all total max-depth exclude apparent-size bytes" },
	df: { s: "hHikTaP", l: "human-readable inodes print-type" },
	pwd: { s: "LP" },
	true: {},
	false: {},
	which: { s: "a" },
	type: { s: "atpP" },
	whoami: {},
	id: { s: "ugnGr" },
	uname: { s: "asnrvmpio", l: "all" },
	hostname: {},
	date: { s: "uR", v: "I", l: "utc iso-8601 rfc-3339" },
	basename: { s: "az", v: "s", l: "multiple suffix" },
	dirname: { s: "z" },
	realpath: { s: "emsqzLP", l: "relative-to relative-base canonicalize-existing canonicalize-missing" },
	readlink: { s: "femnqsvz", l: "canonicalize" },
	sort: { s: "bdfghiMnRrVcCmsuz", v: "kt", l: "reverse numeric-sort unique key field-separator human-numeric-sort version-sort ignore-case check stable" },
	uniq: { s: "cduiz", v: "fsw", l: "count repeated unique ignore-case" },
	cut: { s: "snz", v: "bcdf", l: "bytes characters delimiter fields only-delimited complement output-delimiter" },
	tr: { s: "cCdst", l: "delete squeeze-repeats complement" },
	nl: { v: "bnwsvi" },
	diff: { s: "uqswbBiNaypt", v: "UC", l: "unified brief report-identical-files ignore-all-space ignore-space-change ignore-blank-lines ignore-case color context side-by-side" },
	cmp: { s: "lsb" },
	tree: { s: "adfhiFsCnpugD", v: "LIP", l: "dirsfirst gitignore noreport" },
};

const DIFF_LONG = "stat numstat shortstat name-only name-status patch no-patch cached staged no-color color unified word-diff ignore-all-space ignore-space-change no-ext-diff no-textconv no-renames find-renames summary check exit-code quiet diff-filter relative merge-base no-index raw abbrev full-index";
const LOG_LONG = `${DIFF_LONG} oneline graph decorate all branches tags remotes author grep since until after before format pretty max-count follow no-merges merges first-parent reverse date abbrev-commit left-right count skip regexp-ignore-case show-signature`;

const GIT: Record<string, Spec & { noOperands?: boolean }> = {
	status: { s: "sbvz", v: "u", l: "short branch porcelain long untracked-files ignored show-stash no-renames" },
	diff: { s: "pwbRz", v: "UMCSG", l: DIFF_LONG },
	log: { s: "pwgi", v: "nUSGLMC", l: LOG_LONG, num: true },
	show: { s: "pwsq", v: "UMC", l: LOG_LONG },
	blame: { s: "weslfntbpc", v: "LMC", l: "porcelain line-porcelain date show-email root ignore-rev" },
	"rev-parse": { s: "q", l: "show-toplevel abbrev-ref short verify git-dir is-inside-work-tree show-prefix show-cdup symbolic-full-name quiet" },
	"ls-files": { s: "cdmoisuktz", v: "x", l: "cached deleted modified others ignored stage exclude-standard exclude full-name error-unmatch" },
	describe: { l: "tags all long always dirty abbrev match" },
	shortlog: { s: "sne", l: "summary numbered email all since until" },
	branch: { s: "avrl", l: "all verbose remotes list show-current contains merged no-merged sort format", noOperands: true },
	tag: { s: "l", v: "n", l: "list contains sort format merged no-merged points-at", noOperands: true },
	remote: { s: "v", l: "verbose", noOperands: true },
};

const FIND_FLAGS = new Set("-print -print0 -ls -empty -prune -not ! ( ) -o -a -and -or -true -false -readable -writable -executable".split(" "));
const FIND_VALUES = new Set("-name -iname -path -ipath -regex -iregex -regextype -type -size -maxdepth -mindepth -mtime -mmin -ctime -cmin -atime -amin -user -group -perm -printf".split(" "));
const SED_SCRIPT = /^(?:(?:\d+|\$|\/[^/\\;\n]*\/)(?:,(?:\d+|\$|\/[^/\\;\n]*\/))?)?[p=q]$/;

interface Judgement {
	/** every segment is an allowlisted command that changes nothing */
	readOnly: boolean;
	/** some argument leads outside the workspace */
	outside: boolean;
	reason: string;
}

/** Check one segment. Returns the words that may name files, or a string saying why it is not allowed. */
function checkSegment(words: Word[]): Word[] | string {
	const [head, ...args] = words;
	const name = head.text;
	const bad = (arg: string) => `${name} ${arg} is not on the read-only list`;
	if (name === "echo") return [];
	if (name === "find") {
		const paths: Word[] = [];
		let expression = false;
		for (let i = 0; i < args.length; i++) {
			const arg = args[i].text;
			if (arg === "-newer") {
				expression = true;
				if (args[i + 1]) paths.push(args[++i]);
			} else if (FIND_VALUES.has(arg)) {
				expression = true;
				i++;
			} else if (FIND_FLAGS.has(arg)) expression = true;
			else if (arg.startsWith("-") || expression) return bad(arg);
			else paths.push(args[i]);
		}
		return paths;
	}
	if (name === "sed") {
		const rest = args.filter((a) => !["-n", "-E", "-r", "-s"].includes(a.text));
		const script = rest.shift();
		if (!script || !script.text.split(";").every((part) => SED_SCRIPT.test(part.trim()))) return "only printing sed scripts are read-only";
		const option = rest.find((a) => a.text.startsWith("-"));
		return option ? bad(option.text) : rest;
	}

	let spec: (Spec & { noOperands?: boolean }) | undefined;
	let rest = args;
	if (name === "git") {
		if (rest[0]?.text === "--no-pager") rest = rest.slice(1);
		const sub = rest[0]?.text ?? "";
		rest = rest.slice(1);
		if (sub === "stash" && rest[0]?.text === "list") return rest.length === 1 ? [] : bad("stash list with arguments");
		spec = Object.hasOwn(GIT, sub) ? GIT[sub] : undefined;
		if (!spec) return bad(sub);
	} else {
		spec = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
		if (!spec) return `${name || "(empty)"} is not on the read-only list`;
	}

	const long = new Set((spec.l ?? "").split(" "));
	const files: Word[] = [];
	const operands: string[] = [];
	const options: string[] = [];
	for (const arg of rest) {
		const text = arg.text;
		if (text === "-" || !text.startsWith("-")) {
			operands.push(text);
			files.push(arg);
		}
		// "--" is not trusted to end the options: in `rg -e -- --pre=x` it is a value, and --pre still runs
		else if (text === "--") continue;
		else if (text.startsWith("--")) {
			const eq = text.indexOf("=");
			const option = text.slice(2, eq < 0 ? undefined : eq);
			if (!long.has(option)) return bad(text);
			options.push(`--${option}`);
			if (eq >= 0) files.push({ text: text.slice(eq + 1), tilde: text[eq + 1] === "~" });
		} else if (spec.num && /^-\d+$/.test(text)) continue;
		else {
			for (let i = 1; i < text.length; i++) {
				const letter = text[i];
				options.push(`-${letter}`);
				if (spec.v?.includes(letter)) {
					const value = text.slice(i + 1);
					if (value) files.push({ text: value, tilde: value.startsWith("~") });
					break;
				}
				if (!spec.s?.includes(letter)) return bad(`-${letter}`);
			}
		}
	}

	const has = (...names: string[]) => names.some((n) => options.includes(n));
	// recursion that follows symlinks reads places the path checks never see
	if (name === "ls" && has("-L") && has("-R", "--recursive")) return bad("-RL");
	if (name === "hostname" && operands.length) return bad(operands[0]);
	if (name === "date" && operands.some((o) => !o.startsWith("+"))) return bad("with a time to set");
	if (name === "uniq" && operands.length > 1) return "uniq with two files writes the second";
	if (spec.noOperands && operands.length && !(name === "git" && has("-l", "--list", "--merged", "--no-merged", "--contains"))) return bad("with a name");
	return files;
}

/** Does a name match a pattern of * and ?. Not a regex: many stars would make it backtrack for ages. */
function globMatches(pattern: string, name: string): boolean {
	let p = 0;
	let star = -1;
	let from = 0;
	for (let n = 0; n < name.length; ) {
		if (pattern[p] === "*") {
			star = p++;
			from = n;
		} else if (pattern[p] === "?" || (p < pattern.length && pattern[p] === name[n])) {
			p++;
			n++;
		} else if (star >= 0) {
			p = star + 1;
			n = ++from;
		} else return false;
	}
	while (pattern[p] === "*") p++;
	return p === pattern.length;
}

/** The words the shell makes of one with * or ?; undefined if that is not certain. */
function globbed(word: Word, cwd: string): Word[] | undefined {
	if (!word.glob) return [word];
	if (word.tilde) return undefined;
	let found = [isAbsolute(word.text) ? "/" : ""];
	for (const part of word.text.split("/").filter(Boolean)) {
		if (!/[*?]/.test(part)) {
			found = found.map((base) => `${base}${part}/`);
			continue;
		}
		const next: string[] = [];
		for (const base of found) {
			let names: string[];
			try {
				names = readdirSync(resolve(cwd, base));
			} catch {
				continue;
			}
			for (const name of names) if (globMatches(part, name) && (!name.startsWith(".") || part.startsWith("."))) next.push(`${base}${name}/`);
			if (next.length > 2000) return undefined;
		}
		found = next;
	}
	const texts = found.map((path) => path.slice(0, -1)).filter((path) => existsSync(resolve(cwd, path)) || lstatSync(resolve(cwd, path), { throwIfNoEntry: false }));
	// a pattern that matches nothing stays as it is
	return texts.length ? texts.map((text) => ({ text, tilde: false })) : [{ text: word.text, tilde: false }];
}

/** Is this command read-only, and does it stay in the workspace? */
export function classifyBash(command: string, cwd: string): Judgement {
	const no = (reason: string): Judgement => ({ readOnly: false, outside: false, reason });
	if (command.length > MAX_LENGTH) return no(TOO_LONG);
	const segments = tokenize(command);
	if (typeof segments === "string") return no(segments);
	let count = 0;
	const workspace = physicalPath(resolve(cwd));
	let outside = false;
	let onlyMoved = true;
	for (const segment of segments) {
		if (/^[A-Za-z_]\w*\+?=/.test(segment[0].text)) return no("variable assignment");
		if (segment[0].text === "cd") {
			// only where it is certain to happen, and into a directory of the workspace
			const to = segment[1];
			if (!onlyMoved || segment.mixed || segment.length !== 2 || to.tilde || to.glob || !to.text || to.text.startsWith("-") || process.env.CDPATH) return no("cd is only read-only at the start");
			const next = physicalPath(isAbsolute(to.text) ? to.text : `${resolve(cwd)}${sep}${to.text}`);
			if (!within(workspace, next) || !statSync(next, { throwIfNoEntry: false })?.isDirectory()) return no("cd to a place outside the workspace");
			cwd = next;
			continue;
		}
		onlyMoved = false;
		const words: Word[] = [];
		for (const word of segment) {
			const expanded = globbed(word, cwd);
			if (!expanded || (word.glob && word === segment[0])) return no("shell pattern");
			words.push(...expanded);
			count += expanded.length;
			if (count > 5000) return no(TOO_LONG);
		}
		const files = checkSegment(words);
		if (typeof files === "string") return no(files);
		for (const file of files) {
			let path = file.text;
			if (file.tilde) {
				if (path !== "~" && !path.startsWith("~/")) return no("~user expansion");
				path = homedir() + path.slice(1);
			}
			if (path === "" || path === "-" || path === "/dev/null") continue;
			try {
				// comparing directories opens the files in them, symlinks included
				if (words[0].text === "diff" && statSync(resolve(cwd, path), { throwIfNoEntry: false })?.isDirectory()) return no("diff of directories");
				// not path.resolve: the kernel resolves symlinks before "..", so keep the order
				const absolute = isAbsolute(path) ? path : `${resolve(cwd)}${sep}${path}`;
				if (!within(workspace, physicalPath(absolute))) outside = true;
			} catch {
				outside = true;
			}
		}
	}
	return { readOnly: true, outside, reason: outside ? "reads outside the workspace" : "read-only" };
}

// ---------------------------------------------------------------------------------------------
// Auto mode: everything runs unless it is clearly destructive or reaches outside.
//
// This is a mistake guard, not security. It reads the command text the way a shell roughly would;
// a script file, an alias, `python -c` or a determined model can do anything without being seen.
// When in doubt it lets a command run: a needless prompt is the failure to avoid. The exception is
// a recursive delete whose target cannot be told, which asks.
// ---------------------------------------------------------------------------------------------

/** A piece of a word: literal text, a parameter, a command substitution, known values, or an array. */
type Piece =
	| { text: string; quoted: boolean }
	| { name: string; quoted: boolean; op?: string; arg?: ShellWord }
	| { commands: Item[]; quoted: boolean }
	| { values: string[] }
	| { array: ShellWord[] };
type ShellWord = Piece[];
interface Command {
	words: ShellWord[];
	redirects: { op: string; target: ShellWord }[];
	heredoc?: string;
	/** the heredoc's delimiter was quoted: nothing in it is expanded */
	raw?: boolean;
	/** the command that pipes into this one */
	previous?: Command;
	/** it, or one that pipes into it, downloads something; set when first asked */
	downloads?: boolean;
	/** runs only if the command before it succeeded, or failed (&&, ||) */
	chained: boolean;
}
type Item = Command | "(" | ")" | ";;";

/** A lenient shell reader: it never fails, it just understands less of odd input. */
export function parseShell(source: string, depth = 0, heredocBody = false): Item[] {
	const items: Item[] = [];
	let i = 0;
	let command: Command = { words: [], redirects: [], chained: false };
	let word: ShellWord | undefined;
	let redirect: string | undefined;
	let heredocs: { delimiter: string; strip: boolean; literal: boolean; command: Command }[] = [];

	const add = (text: string, quoted = false) => {
		word ??= [];
		const last = word[word.length - 1];
		if (last && "text" in last && last.quoted === quoted) last.text += text;
		else word.push({ text, quoted });
	};
	const push = (piece: Piece) => (word ??= []).push(piece);
	const endWord = () => {
		if (!word) return;
		if (redirect === "<<" || redirect === "<<-") {
			const delimiter = word.map((p) => ("text" in p ? p.text : "")).join("");
			const literal = word.some((p) => "text" in p && p.quoted);
			heredocs.push({ delimiter, strip: redirect === "<<-", literal, command });
		} else if (redirect) command.redirects.push({ op: redirect, target: word });
		else command.words.push(word);
		word = undefined;
		redirect = undefined;
	};
	const endCommand = (by: "|" | "&&" | "\n" | ";" = ";") => {
		endWord();
		redirect = undefined;
		const done = command;
		const empty = !done.words.length && !done.redirects.length;
		// a line may be broken after | and &&
		if (empty && by === "\n") return;
		if (!empty) items.push(done);
		command = { words: [], redirects: [], previous: by === "|" ? (empty ? done.previous : done) : undefined, chained: by === "&&" };
	};

	/**
	 * From the character after an opening bracket: the text up to its closing one. Brackets in quotes,
	 * comments and heredoc bodies (`"$(cat <<'EOF' ... EOF)"`, the usual commit message) do not count.
	 */
	const balanced = (open: string, close: string): string => {
		const start = i;
		let level = 1;
		const pending: string[] = [];
		for (; i < source.length; i++) {
			const c = source[i];
			if (c === "\\") i++;
			else if (c === "'") {
				const end = source.indexOf("'", i + 1);
				i = end < 0 ? source.length : end;
			} else if (c === '"') {
				for (i++; i < source.length && source[i] !== '"'; i++) {
					if (source[i] === "\\") i++;
					else if (source[i] === "$" && source[i + 1] === "(") {
						i += 2;
						balanced("(", ")");
						i--;
					}
				}
			} else if (c === "#" && open === "(" && /\s/.test(source[i - 1])) {
				while (i + 1 < source.length && source[i + 1] !== "\n") i++;
			} else if (c === "<" && open === "(" && source[i + 1] === "<" && source[i + 2] !== "<" && source[i - 1] !== "<") {
				const match = /^<<-?[ \t]*\\?(['"]?)([\w.-]+)\1/.exec(source.slice(i, i + 200));
				if (match) {
					pending.push(match[2]);
					i += match[0].length - 1;
				}
			} else if (c === "\n" && pending.length) {
				while (pending.length && i < source.length) {
					let end = source.indexOf("\n", i + 1);
					if (end < 0) end = source.length;
					if (source.slice(i + 1, end).replace(/^\t+/, "") === pending[0]) pending.shift();
					i = end;
				}
				i--;
			} else if (c === open) level++;
			else if (c === close && --level === 0) return source.slice(start, i++);
		}
		return source.slice(start);
	};
	const nested = (text: string) => (depth < 8 ? parseShell(text, depth + 1) : []);

	/** The inside of ${...}. */
	const parameter = (text: string, quoted: boolean): Piece => {
		const [, prefix, name, , rest] = /^([!#]?)(\w+|[@*#?$!-])(\[[^\]]*\])?([\s\S]*)$/.exec(text) ?? [];
		if (name === undefined || prefix === "!") return { name: "{", quoted };
		if (prefix === "#") return { name: "#", quoted };
		if (!rest) return { name, quoted };
		const [, op, arg] = /^(:?[-=?+]|%%?|##?)([\s\S]*)$/.exec(rest) ?? [];
		if (op === undefined) return { name, quoted, op: "other" };
		const first = nested(`x ${arg}`)[0];
		return { name, quoted, op, arg: (typeof first === "object" && first.words[1]) || [] };
	};

	/** `$...` or a backtick at position i. */
	const expansion = (quoted: boolean) => {
		if (source[i] === "`") {
			let text = "";
			for (i++; i < source.length && source[i] !== "`"; i++) text += source[i] === "\\" ? (source[++i] ?? "") : source[i];
			i++;
			return push({ commands: nested(text), quoted });
		}
		const next = source[i + 1] ?? "";
		if (next === "(") {
			i += 2;
			const arithmetic = source[i] === "(";
			const text = balanced("(", ")");
			return push(arithmetic ? { name: "((", quoted } : { commands: nested(text), quoted });
		}
		if (next === "{") {
			i += 2;
			return push(parameter(balanced("{", "}"), quoted));
		}
		const name = /^(?:[A-Za-z_]\w*|[0-9@*#?$!-])/.exec(source.slice(i + 1, i + 200))?.[0];
		if (!name) {
			add("$", quoted);
			i++;
			return;
		}
		i += name.length + 1;
		push({ name, quoted });
	};

	const readHeredocs = () => {
		for (const doc of heredocs) {
			const lines: string[] = [];
			while (i < source.length) {
				let end = source.indexOf("\n", i);
				if (end < 0) end = source.length;
				const line = source.slice(i, end);
				i = end + 1;
				if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
				lines.push(line);
			}
			doc.command.heredoc = lines.join("\n");
			doc.command.raw = doc.literal;
			// an unquoted delimiter means $(...) in the body still runs
			if (!doc.literal && depth < 8) items.push(...parseShell(doc.command.heredoc, depth + 1, true));
		}
		heredocs = [];
	};

	if (heredocBody) {
		while (i < source.length) {
			if (source[i] === "\\") i += 2;
			else if (source[i] === "$" || source[i] === "`") expansion(true);
			else i++;
		}
		return ((word ?? []) as ShellWord).flatMap((piece) => ("commands" in piece ? ["(" as const, ...piece.commands, ")" as const] : []));
	}

	while (i < source.length) {
		const c = source[i];
		if (c === " " || c === "\t" || c === "\r") {
			endWord();
			i++;
		} else if (c === "\n") {
			endCommand("\n");
			i++;
			readHeredocs();
		} else if (c === "#" && !word) {
			while (i < source.length && source[i] !== "\n") i++;
		} else if (c === "'") {
			let end = source.indexOf("'", i + 1);
			if (end < 0) end = source.length;
			add(source.slice(i + 1, end), true);
			i = end + 1;
		} else if (c === '"') {
			add("", true);
			for (i++; i < source.length && source[i] !== '"'; ) {
				const d = source[i];
				if (d === "$" || d === "`") expansion(true);
				else if (d === "\\" && '$`"\\\n'.includes(source[i + 1] ?? "x")) {
					if (source[i + 1] !== "\n") add(source[i + 1], true);
					i += 2;
				} else {
					add(d, true);
					i++;
				}
			}
			i++;
		} else if (c === "\\") {
			if (source[i + 1] !== "\n") add(source[i + 1] ?? "", true);
			i += 2;
		} else if (c === "$" && source[i + 1] === "'") {
			let text = "";
			for (i += 2; i < source.length && source[i] !== "'"; i++) text += source[i] === "\\" ? (source[++i] ?? "") : source[i];
			i++;
			add(text, true);
		} else if (c === "$" || c === "`") expansion(false);
		else if ((c === "<" || c === ">") && source[i + 1] === "(") {
			i += 2;
			push({ commands: nested(balanced("(", ")")), quoted: true });
		} else if ((c === "<" || c === ">" || (c === "&" && source[i + 1] === ">")) && !(command.words[0] && literal(command.words[0]) === "[[")) {
			// digits right before are the file descriptor, not an argument
			if (word && word.length === 1 && "text" in word[0] && !word[0].quoted && /^\d+$/.test(word[0].text)) word = undefined;
			endWord();
			const op = /^(?:<<<|<<-|<<|<>|<&|<|&>>|&>|>>|>&|>\||>)/.exec(source.slice(i, i + 3))![0];
			redirect = op;
			i += op.length;
		} else if (c === ";" && /^;[;&]/.test(source.slice(i, i + 2))) {
			endCommand();
			items.push(";;");
			i += source[i + 2] === "&" ? 3 : 2;
		} else if (c === ";" || c === "&") {
			const and = c === "&" && source[i + 1] === "&";
			endCommand(and ? "&&" : ";");
			i += and ? 2 : 1;
		} else if (c === "|") {
			const or = source[i + 1] === "|";
			endCommand(or ? "&&" : "|");
			i += or || source[i + 1] === "&" ? 2 : 1;
		} else if (c === "(" && source[i + 1] === "(" && !word && !command.words.length) {
			i += 2;
			balanced("(", ")");
			if (source[i] === ")") i++;
		} else if (c === "(" && word?.length === 1 && "text" in word[0] && !word[0].quoted && /^[A-Za-z_]\w*\+?=$/.test(word[0].text)) {
			i++;
			push({ array: nested(balanced("(", ")")).flatMap((item) => (typeof item === "string" ? [] : item.words)) });
		} else if (c === "(" && word && command.words.length && "text" in word[word.length - 1] && /[!?*+@]$/.test((word[word.length - 1] as { text: string }).text)) {
			// an extended pattern: !(keep) is nearly everything, @(a|b) some names
			const last = word[word.length - 1] as { text: string };
			const all = last.text.endsWith("!");
			last.text = last.text.slice(0, -1);
			i++;
			balanced("(", ")");
			add(all ? "*" : "[0-9]");
		} else if (c === "(" || c === ")") {
			endCommand();
			items.push(c);
			i++;
		} else {
			add(c);
			i++;
		}
	}
	endCommand();
	return items;
}

/** The word's text if it is all literal. */
function literal(word: ShellWord): string | undefined {
	let text = "";
	for (const piece of word) {
		if (!("text" in piece)) return undefined;
		text += piece.text;
	}
	return text;
}

// Expanded words are plain strings in which these stand for what is not known exactly.
/** any text, even none */
const ANY = "\uE000";
/** an unquoted * */
const STAR = "\uE001";
/** an unquoted ? or [...] */
const ONE = "\uE002";
/** some text that is not empty and has no slash: a number, a date, the name of a file that was picked */
const NAME = "\uE003";
const [OPEN, COMMA, CLOSE] = ["\uE004", "\uE005", "\uE006"];
const MARKS = /[\uE000-\uE003]/;
/** *, .*, *.*, [a-z]*, .[!.]*: nothing in the name narrows it down */
const BROAD = /^\.{0,2}[\uE001\uE002]+(\.\uE001+)?$/;
const MAX_VALUES = 256;

/** Back to something a person, or the reader above, can read. */
const decode = (text: string) => text.replace(/\uE001/g, "*").replace(/\uE002/g, "?").replace(/\uE003/g, "x").replace(/\uE000/g, "$unknown");

interface Shell {
	/** where it may be; ANY after a cd that cannot be followed */
	cwds: string[];
	previous: string[];
	/** every value a variable may have */
	vars: Map<string, string[]>;
	functions: Map<string, Item[]>;
	/** files that were downloaded */
	fetched: Set<string>;
	/** variables that were never set are empty, rather than unknown */
	unsetIsEmpty?: boolean;
}

interface Place {
	workspace: string;
	home: string;
	temps: string[];
	/** on another machine: nothing can be looked up */
	remote?: boolean;
	found: Set<string>;
	/** how much was done so far, shared by all copies of this */
	work: { done: number };
}

const fork = (shell: Shell, change: Partial<Shell> = {}): Shell => ({ ...shell, vars: new Map(shell.vars), functions: new Map(shell.functions), ...change });
const union = (a: string[], b: string[]) => {
	const all = [...new Set([...a, ...b])];
	return all.length > MAX_VALUES ? [ANY] : all;
};
/** About a second of work at worst; a script of thousands of lines takes a small part of it. */
const MAX_WORK = 60_000;
const MAX_LENGTH = 1_000_000;
/** wrappers around wrappers: env nice timeout ... */
const MAX_NESTING = 30;
const TOO_LONG = "too long to check";
class TooLong extends Error {
	constructor() {
		super(TOO_LONG);
	}
}
function step(place: Place, size = 0) {
	place.work.done += 1 + size / 20;
	if (place.work.done > MAX_WORK) throw new TooLong();
}

/** Mark the pattern characters of unquoted text. */
function patterns(text: string): string {
	if (!/[*?[{},]/.test(text)) return text;
	return text
		.replace(/\[([^\]/[]{1,60})\]/g, (_all, set) => (/^[0-9-]+$/.test(set) ? NAME : ONE))
		.replace(/\*/g, STAR)
		.replace(/\?/g, ONE)
		.replace(/\{\}|[{},]/g, (c) => (c === "{" ? OPEN : c === "}" ? CLOSE : c === "," ? COMMA : c));
}

/** {a,b} and {1..9}, innermost first. */
function braces(text: string): string[] {
	const plain = (t: string) => t.replace(/[\uE004-\uE006]/g, (c) => (c === OPEN ? "{" : c === CLOSE ? "}" : ","));
	let texts = [text];
	for (let round = 0; round < 32; round++) {
		let again = false;
		texts = texts.flatMap((t) => {
			const first = t.indexOf(OPEN);
			const close = first < 0 ? -1 : t.indexOf(CLOSE, first);
			if (close >= 0) {
				const open = t.lastIndexOf(OPEN, close);
				const inside = t.slice(open + 1, close);
				const parts = /^[\w-]+\.\.[\w-]+(\.\.\d+)?$/.test(inside) ? [NAME] : inside.split(COMMA);
				again = true;
				return (parts.length > 1 || parts[0] === NAME ? parts : [`{${inside}}`]).map((part) => t.slice(0, open) + part + t.slice(close + 1));
			}
			return [t];
		});
		if (texts.length > MAX_VALUES) return [ANY];
		if (!again) return texts.map(plain);
	}
	return [ANY];
}

function parameterValues(name: string, shell: Shell, place: Place): string[] | undefined {
	if (shell.vars.has(name)) return shell.vars.get(name);
	if (/^(\(\(|[$#?]|RANDOM|SECONDS|UID|EUID|PPID|BASHPID|LINENO|EPOCHSECONDS|USER|LOGNAME|HOSTNAME)$/.test(name)) return [NAME];
	if (name === "HOME") return [place.home];
	if (name === "PWD") return shell.cwds;
	if (name === "OLDPWD") return shell.previous;
	if (name === "TMPDIR") return [place.temps[0]];
	if (name === "0") return ["bash"];
	if (name === "{" || name === "!") return [ANY];
	// the shell inherits our environment
	return (!place.remote && process.env[name]) || undefined ? [process.env[name] as string] : undefined;
}

function parameterOf(piece: { name: string; op?: string; arg?: ShellWord }, shell: Shell, place: Place): string[] {
	const { op } = piece;
	const values = parameterValues(piece.name, shell, place);
	const arg = () => (piece.arg?.length ? expand(piece.arg, shell, place) : [""]);
	const unset = [shell.unsetIsEmpty ? "" : ANY];
	if (!op) return values ?? unset;
	if (/^:?[-=]$/.test(op)) return values === undefined ? arg() : values.includes("") ? union(values.filter(Boolean), arg()) : values;
	// the shell stops here if it is not set
	if (/^:?\?$/.test(op)) return values ?? [NAME];
	if (/^:?\+$/.test(op)) return values === undefined ? [""] : union([""], arg());
	if (values === undefined) return unset;
	const pattern = arg()[0];
	return values.map((value) => {
		if (op[0] === "%") {
			if (!MARKS.test(pattern)) return value.endsWith(pattern) ? value.slice(0, value.length - pattern.length) : value;
			if (pattern === `/${STAR}` && op === "%") return value.replace(/\/[^/]*$/, "");
			if (pattern === `.${STAR}` && op === "%") return value.replace(/\.[^./]*$/, "");
		}
		if (op[0] === "#") {
			if (!MARKS.test(pattern)) return value.startsWith(pattern) ? value.slice(pattern.length) : value;
			if (pattern === `${STAR}/` && op === "##") return value.slice(value.lastIndexOf("/") + 1);
		}
		return value.includes("/") || value.includes(ANY) || value === "" ? ANY : NAME;
	});
}

/** Every value a word can take, or every word it becomes. */
function expand(word: ShellWord, shell: Shell, place: Place): string[] {
	let texts = [""];
	let braced = false;
	word.forEach((piece, index) => {
		let values: string[];
		if ("text" in piece) {
			let text = piece.text;
			if (!piece.quoted) {
				// ~ is home; ~user is somewhere unknown
				if (index === 0 && text.startsWith("~")) text = /^~(\/|$)/.test(text) ? place.home + text.slice(1) : ANY + text;
				text = patterns(text).replace(/([\uE004\uE005])~(?=[/\uE005\uE006])/g, (_all, before) => before + place.home);
				braced ||= text.includes(OPEN);
			}
			values = [text];
		} else if ("values" in piece) values = piece.values;
		else if ("array" in piece) values = piece.array.length ? piece.array.flatMap((element) => expand(element, shell, place)) : [""];
		else {
			values = "name" in piece ? parameterOf(piece, shell, place) : outputsOf(piece.commands, shell, place);
			if (!piece.quoted) values = values.flatMap((value) => (/\s/.test(value) ? value.trim().split(/\s+/) : [value]));
			// a=$a$a, many times over
			if (texts[0].length + values[0].length > 10_000) values = [ANY];
		}
		if (texts.length * values.length > MAX_VALUES) values = [ANY];
		texts = values.length === 1 ? texts.map((start) => start + values[0]) : texts.flatMap((start) => values.map((end) => start + end));
	});
	if (!braced) return texts.map((text) => text.replace(/[\uE004-\uE006]/g, (c) => (c === OPEN ? "{" : c === CLOSE ? "}" : ",")));
	const all = texts.flatMap(braces);
	return all.length > MAX_VALUES ? [ANY] : all;
}

/** What a command substitution prints: one entry for each word it may consist of. */
function outputsOf(items: Item[], shell: Shell, place: Place): string[] {
	step(place, shell.vars.size / 4);
	const inner = fork(shell);
	const commands = items.filter((item): item is Command => typeof item !== "string");
	const piped = new Set(commands.map((command) => command.previous));
	let lines: string[] = [];
	for (const command of commands) {
		step(place);
		const words = assignments(withoutKeywords(command.words).words, inner, place);
		if (!words.length) continue;
		if (changeDirectory(words, inner, place)) continue;
		if (piped.has(command)) continue;
		lines = union(lines, produced({ ...command, words }, inner, place));
	}
	return lines.length ? lines : [""];
}

/** The lines a command prints, as far as they may name files. */
function produced(command: Command, shell: Shell, place: Place, depth = 0): string[] {
	step(place, command.words.length);
	if (depth > MAX_NESTING) return [ANY];
	const values = command.words.map((word) => expand(word, shell, place));
	const args = values.slice(1).flat();
	const plain = args.filter((a) => !a.startsWith("-"));
	const flag = (letters: string, ...long: string[]) => args.some((a) => (/^-[a-zA-Z0-9]+$/.test(a) ? [...letters].some((l) => a.includes(l)) : long.includes(a.split("=")[0])));
	const input = () => {
		const last = command.previous;
		return last ? produced(last, shell, place, depth + 1) : [ANY];
	};
	/** some of these lines */
	const some = (lines: string[]) => lines.map((line) => (/[\uE001\uE002]/.test(line) ? line.replace(/[\uE001\uE002]+/g, NAME) : line));
	const name = basename(values[0]?.[0] ?? "");
	switch (name) {
		case "[":
		case "[[":
		case "test":
		case "true":
		case "false":
		case "set":
		case ":":
			return [];
		case "command":
		case "env":
			return command.words.length > 1 && !args[0].startsWith("-") && !args[0].includes("=") ? produced({ ...command, words: command.words.slice(1) }, shell, place, depth + 1) : [ANY];
		case "pwd":
			return shell.cwds;
		case "echo":
			return args.filter((a) => !/^-[neE]+$/.test(a));
		case "printf":
			return args.length > 1 && /^['"]?%[sq](\\n|\\0)?$/.test(args[0]) ? args.slice(1) : [ANY];
		case "dirname":
			return plain.map((p) => (p === ANY ? ANY : dirname(p)));
		case "basename":
			return plain.slice(0, flag("as") ? undefined : 1).map((p) => trimSlashes(p).split("/").pop() as string);
		case "realpath":
		case "readlink":
			return plain.length ? plain : [ANY];
		case "mktemp": {
			const next = (...names: string[]) => {
				const at = args.findIndex((a) => names.includes(a) || (names[0] === "-p" && /^-[a-z]*p$/.test(a)));
				return at >= 0 ? args[at + 1] : args.find((a) => a.startsWith("--tmpdir="))?.slice(9);
			};
			const directory = next("-p") ?? (args.some((a) => a === "--tmpdir" || /^-[a-z]*t$/.test(a)) ? place.temps[0] : undefined);
			const template = args.filter((a, i) => !a.startsWith("-") && !/^-[a-z]*p$/.test(args[i - 1] ?? "")).pop();
			if (template === undefined) return [`${directory || place.temps[0]}/mktemp`];
			const made = template.replace(/X{3,}/, NAME);
			return [isAbsolute(made) || made.startsWith(ANY) || directory === undefined ? made : `${directory}/${made}`];
		}
		case "date":
		case "seq":
		case "whoami":
		case "id":
		case "uname":
		case "hostname":
		case "nproc":
		case "wc":
		case "uuidgen":
		case "openssl":
		case "expr":
		case "bc":
			return [NAME];
		case "ls": {
			if (flag("d", "--directory")) return plain;
			if (!plain.length) return [STAR];
			// the entries of a directory, but the files as they were given
			return plain.map((p) => (MARKS.test(p) && !p.endsWith("/") ? p : statOf(p, shell, place)?.isFile() ? p : STAR));
		}
		case "find":
			return findParts(values).values;
		case "fd":
		case "fdfind":
			return fdParts(values).values;
		case "rg":
			if (args.includes("--files")) return flag("gt", "--glob", "--type") ? [NAME] : [STAR];
			return flag("lL", "--files-with-matches", "--files-without-match") ? [NAME] : [ANY];
		case "git": {
			const [sub, ...rest] = subcommands(args, GIT_VALUED);
			if (sub === "rev-parse" && rest.includes("--show-toplevel")) return shell.cwds.map((cwd) => (within(place.workspace, cwd) ? place.workspace : cwd));
			if (sub === "ls-files") return rest.some((a) => /^(-[a-z]*d|--deleted)$/.test(a) || (!a.startsWith("-") && !BROAD.test(pathspec(a)) && !/^\.?\/?$/.test(a))) ? [NAME] : [STAR];
			if (["rev-parse", "diff", "status", "describe", "log", "branch", "symbolic-ref", "show"].includes(sub)) return [NAME];
			return [ANY];
		}
		case "grep":
		case "egrep":
		case "fgrep":
			if (flag("lL", "--files-with-matches", "--files-without-match")) return [NAME];
			return command.previous ? (flag("v", "--invert-match") ? input() : some(input())) : [ANY];
		case "head":
		case "tail":
			return command.previous ? some(input()) : [ANY];
		case "sort":
		case "uniq":
		case "tac":
		case "shuf":
		case "tee":
		case "xargs":
			return command.previous && (name !== "xargs" || !plain.length) ? input() : [ANY];
		case "cat":
			return command.previous && !plain.length ? input() : [ANY];
		default:
			return [ANY];
	}
}

// ---- where a path leads ----

/** Without the slashes at the end. (A regex for it takes quadratic time on many slashes elsewhere.) */
function trimSlashes(path: string): string {
	let end = path.length;
	while (end > 1 && path[end - 1] === "/") end--;
	return path.slice(0, end);
}
const absolutes = (text: string, shell: Shell): string[] => (isAbsolute(text) ? [text] : shell.cwds.map((cwd) => `${cwd}/${text}`));

/** `path` (absolute) as the kernel would see it; a final symlink is kept unless followed. */
function locate(path: string, follow: boolean): string | undefined {
	// longer than any path can be
	if (path.length > 4096) return undefined;
	const key = `${follow}${path}`;
	if (!located.has(key)) located.set(key, locateNow(path, follow));
	return located.get(key);
}
/** Nothing changes while one command is judged. */
const located = new Map<string, string | undefined>();
function locateNow(path: string, follow: boolean): string | undefined {
	try {
		const name = basename(path);
		if (follow || path.endsWith("/") || name === "." || name === "..") return physicalPath(path);
		return join(physicalPath(dirname(path)), name);
	} catch {
		return undefined;
	}
}

function statOf(text: string, shell: Shell, place: Place) {
	if (place.remote || MARKS.test(text) || shell.cwds.some((cwd) => MARKS.test(cwd))) return undefined;
	try {
		return statSync(absolutes(text, shell)[0], { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}

function exists(path: string, place: Place): boolean {
	if (place.remote) return true;
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return true;
	}
}

type Spot =
	| { kind: "unknown" }
	/** exactly this path */
	| { kind: "path"; real: string }
	/** some entry whose name is not known; `real` has a placeholder in its place */
	| { kind: "some"; real: string; base: string; label: string }
	/** everything in `real`, or (maybe) an entry of it whose name may turn out empty */
	| { kind: "all"; real: string; maybe: boolean };

function spots(text: string, shell: Shell, follow = false): Spot[] {
	if (text.split("/", 1)[0] === ANY) return [{ kind: "unknown" }];
	return absolutes(text, shell).map((full): Spot => {
		if (!isAbsolute(full)) return { kind: "unknown" };
		let prefix = "";
		const tail: string[] = [];
		for (const part of full.split("/").slice(1)) {
			if (!tail.length && !MARKS.test(part)) prefix += `/${part}`;
			else if (part === "" || part === ".") continue;
			else if (part === "..") tail.pop();
			else tail.push(part);
		}
		if (!tail.length) {
			const real = locate(prefix || "/", follow);
			return real === undefined ? { kind: "unknown" } : { kind: "path", real };
		}
		const base = locate(prefix || "/", true);
		if (base === undefined) return { kind: "unknown" };
		const names = tail.map((part) => (MARKS.test(part) ? "x" : part));
		const last = tail[tail.length - 1];
		if (last === ANY || BROAD.test(last)) return { kind: "all", real: join(base, ...names.slice(0, -1)), maybe: last === ANY };
		return { kind: "some", real: join(base, ...names), base, label: decode(join(base, ...tail)) };
	});
}

const inTemp = (path: string, place: Place) =>
	place.temps.some((temp) => path !== temp && within(temp, path) && !(within(temp, place.home) && within(place.home, path)));
/** in neither the workspace nor scratch space */
const foreign = (path: string, place: Place) => !within(place.workspace, path) && !inTemp(path, place);
/** strictly below the workspace, or scratch space */
const expendable = (path: string, place: Place) => (path !== place.workspace && within(place.workspace, path)) || inTemp(path, place);

const CACHES = [".cache", ".npm/_cacache", ".npm/_npx", ".cargo/registry", ".gradle/caches", "Library/Caches"];
/** Made again when needed. Not Hugging Face's: it holds large downloads and the login. */
function isCache(path: string, place: Place): boolean {
	return !within(join(place.home, ".cache/huggingface"), path) && CACHES.some((cache) => path !== join(place.home, cache) && within(join(place.home, cache), path));
}
/** Where a build puts its result: replacing the previous one is the point. */
const isInstallDir = (path: string, place: Place) =>
	[".local/bin", "bin", ".config/systemd/user", ".local/share/applications"].some((dir) => within(join(place.home, dir), path)) || isCache(path, place);

/** Why deleting the tree at `real` should be confirmed. `exact`: it is this path, not one like it. */
function treeDanger(real: string, place: Place, exact: boolean, label = real): string | undefined {
	if (!place.remote && within(real, place.workspace)) return real === place.workspace ? "the whole workspace" : `${real}, which holds the workspace`;
	if (within(real, place.home)) return real === place.home ? "your home directory" : `${real}, which holds your home directory`;
	if (within(place.workspace, real)) {
		const git = basename(real) === ".git" || /\/\.git\/(objects|refs)$/.test(real);
		return git ? "a git repository's history" : undefined;
	}
	if (inTemp(real, place) || isCache(real, place)) return undefined;
	// an old worktree or copy next to the project that is already gone
	if (exact && !exists(real, place) && (within(place.home, real) || dirname(real) === dirname(place.workspace))) return undefined;
	return `${label}, outside the workspace`;
}

const UNKNOWN = "something that cannot be told from the command";

/** Why deleting what this text names should be confirmed. */
function deleteDanger(text: string, shell: Shell, place: Place, recursive: boolean): string | undefined {
	if (text === "") return undefined;
	for (const spot of spots(text, shell)) {
		if (spot.kind === "unknown") {
			if (recursive) return UNKNOWN;
			continue;
		}
		if (!recursive && !exists(spot.kind === "some" ? spot.base : spot.real, place)) continue;
		let danger: string | undefined;
		if (spot.kind === "some") danger = treeDanger(spot.real, place, false, spot.label);
		else if (spot.kind === "all") {
			if (!spot.maybe) danger = treeDanger(spot.real, place, false);
			else if (recursive ? !expendable(spot.real, place) : foreign(spot.real, place)) return recursive ? UNKNOWN : `files in ${spot.real}, outside the workspace`;
			if (danger) danger = `everything in ${danger}`;
		} else if (recursive) danger = treeDanger(spot.real, place, true);
		else if (foreign(spot.real, place) && !isCache(spot.real, place)) {
			// rm leaves directories alone
			if (place.remote || !lstatSync(spot.real).isDirectory()) danger = `${spot.real}, a file outside the workspace`;
		}
		if (danger) return danger;
	}
	return undefined;
}

/** Why overwriting this file should be confirmed. `source`: copied into it if it is a directory. */
function overwriteDanger(texts: string[], shell: Shell, place: Place, source?: string, follow = true): string | undefined {
	for (const text of texts) {
		if (text === "") continue;
		for (const spot of spots(text, shell, true)) {
			if (spot.kind === "unknown") continue;
			if (spot.kind !== "path") {
				// "> ~/log-$(date)" is a new file; a pattern names ones that are there
				if (/[\uE001\uE002]/.test(text) && foreign(spot.real, place) && !isInstallDir(spot.real, place) && exists(spot.kind === "some" ? spot.base : spot.real, place))
					return spot.kind === "some" ? `${spot.label}, outside the workspace` : `files in ${spot.real}, outside the workspace`;
				continue;
			}
			let { real } = spot;
			if (/^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|disk|md|dm-)/.test(real)) return `the device ${real}`;
			if (place.remote) continue;
			try {
				let stat = statSync(real, { throwIfNoEntry: false });
				if (stat?.isDirectory() && source) {
					real = join(real, basename(source));
					stat = statSync(real, { throwIfNoEntry: false });
				}
				// ln replaces a link itself, and that loses nothing
				if (!follow && absolutes(text, shell).some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) continue;
				if (stat?.isFile() && foreign(real, place) && !isInstallDir(real, place)) return `${real}, a file outside the workspace`;
			} catch {
				// unreadable: the command cannot do much with it either
			}
		}
	}
	return undefined;
}

/** Why moving this away should be confirmed. */
function moveDanger(text: string, shell: Shell, place: Place): string | undefined {
	for (const spot of spots(text, shell)) {
		if (spot.kind === "unknown") continue;
		if (spot.kind === "path") {
			if (within(spot.real, place.workspace) || within(spot.real, place.home)) return `moves ${spot.real} away`;
			if (spot.real === join(place.workspace, ".git")) return "moves the git repository's history away";
		}
		if (foreign(spot.real, place) && !isCache(spot.real, place) && exists(spot.kind === "some" ? spot.base : spot.real, place))
			return `moves ${spot.kind === "some" ? spot.label : spot.kind === "all" ? `everything in ${spot.real}` : spot.real} away, from outside the workspace`;
	}
	return undefined;
}

// ---- find and fd ----

/** Does the pattern say anything about the name? */
const narrows = (pattern: string) => /[\p{L}\p{N}_]/u.test(decode(pattern).replace(/\[[^\]]*\]/g, ""));

/** Does this find expression pick out particular files? Every branch of an -o must, any part of an "and" may. */
function narrowExpression(tokens: string[]): boolean {
	let i = 0;
	const parse = (depth: number): boolean => {
		const branches: { narrow: boolean; prune: boolean }[] = [{ narrow: false, prune: false }];
		let negated = false;
		while (i < tokens.length) {
			const token = tokens[i++];
			const branch = branches[branches.length - 1];
			let narrow = false;
			if (token === ")") break;
			if (token === "!" || token === "-not") {
				negated = !negated;
				continue;
			}
			if (token === "-o" || token === "-or" || token === ",") branches.push({ narrow: false, prune: false });
			else if (token === "(") narrow = depth < 50 && parse(depth + 1);
			else if (token === "-prune") branch.prune = true;
			else if (/^-i?(name|path|wholename|regex)$/.test(token)) narrow = narrows(tokens[i++] ?? "");
			else if (/^-[amc](time|min)$/.test(token)) narrow = !(tokens[i++] ?? "").startsWith("+");
			else if (token === "-size") narrow = !/^\+0/.test(tokens[i++] ?? "");
			else if (/^-(newer\w*|samefile|inum|links|lname|ilname)$/.test(token)) narrow = !!tokens[i++];
			else if (token === "-empty") narrow = true;
			if (narrow && !negated) branch.narrow = true;
			negated = false;
		}
		// `-path x -prune -o ...` leaves x out; a -prune on its own does not
		const picked = branches.length > 1 ? branches.filter((branch) => !branch.prune) : branches;
		return picked.length > 0 && picked.every((branch) => branch.narrow);
	};
	return parse(0);
}

/** `values`: what {} stands for. `runs`: where the commands of -exec are, as [from, to) in the words. */
function findParts(values: string[][]): { values: string[]; deletes: boolean; runs: [number, number][] } {
	const texts = values.map((v) => v[0]);
	let i = 1;
	while (/^-([HLP]|O\d)$/.test(texts[i] ?? "")) i++;
	const roots: string[] = [];
	while (i < texts.length && !/^[-(!]/.test(texts[i])) roots.push(...values[i++]);
	const tests: string[] = [];
	const runs: [number, number][] = [];
	let deletes = false;
	for (; i < texts.length; i++) {
		if (/^-(exec|execdir|ok|okdir)$/.test(texts[i])) {
			const from = i + 1;
			while (i < texts.length && texts[i] !== ";" && texts[i] !== "+") i++;
			runs.push([from, i]);
		} else if (texts[i] === "-delete") deletes = true;
		else tests.push(texts[i]);
	}
	const at = tests.indexOf("-name");
	const name = at >= 0 && !MARKS.test(patterns(tests[at + 1] ?? "*")) ? `${NAME}/${tests[at + 1]}` : NAME;
	const entry = narrowExpression(tests) ? name : STAR;
	return { values: (roots.length ? roots : ["."]).map((root) => `${trimSlashes(root)}/${entry}`), deletes, runs };
}

function fdParts(values: string[][]): { values: string[]; runs: [number, number][] } {
	const texts = values.map((v) => v[0]);
	const run = texts.findIndex((t) => /^(-x|-X|--exec|--exec-batch)$/.test(t));
	const end = run < 0 ? texts.length : run;
	let narrow = false;
	const operands: string[][] = [];
	for (let i = 1; i < end; i++) {
		if (/^(-e|--extension|-S|--size|--changed-within|--newer)(=|$)/.test(texts[i])) narrow = true;
		if (/^-([eEtdSjc]|-(extension|exclude|type|max-depth|min-depth|exact-depth|size|changed-within|changed-before|newer|older|threads|color|owner))$/.test(texts[i])) i++;
		else if (!texts[i].startsWith("-")) operands.push(values[i]);
	}
	const [pattern, ...roots] = operands;
	narrow ||= !!pattern && narrows(pattern[0]);
	return { values: (roots.length ? roots.flat() : ["."]).map((root) => `${trimSlashes(root)}/${narrow ? NAME : STAR}`), runs: run < 0 ? [] : [[run + 1, texts.length]] };
}

/** The command of -exec or xargs, with its placeholder (or, without one, its end) filled in. */
function fill(words: ShellWord[], placeholder: string | undefined, values: string[]): ShellWord[] {
	let used = false;
	const filled = placeholder
		? words.map((word) =>
				word.flatMap((piece): ShellWord => {
					if (!("text" in piece) || !piece.text.includes(placeholder)) return [piece];
					used = true;
					return piece.text.split(placeholder).flatMap((text, i): ShellWord => [...(i ? [{ values }] : []), { text, quoted: piece.quoted }]);
				}),
			)
		: words;
	return used || placeholder ? filled : [...words, [{ values }]];
}

// ---- commands ----

const DOWNLOADERS = new Set(["curl", "wget"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash"]);
const INTERPRETERS = /^(python[\d.]*|node|perl|ruby|php)$/;
const KEYWORDS = new Set("if then else elif fi do done while until esac ! { } time coproc".split(" "));
/** commands that run another command: their options that take a value, and operands before it */
const WRAPPERS: Record<string, { values?: string[]; operands?: number }> = {
	sudo: { values: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group"] },
	doas: { values: ["-u", "-C"] },
	env: { values: ["-u", "-C", "--unset", "--chdir"] },
	command: {},
	builtin: {},
	exec: { values: ["-a"] },
	nohup: {},
	setsid: {},
	chronic: {},
	caffeinate: { values: ["-t", "-w"] },
	unbuffer: {},
	busybox: {},
	shx: {},
	"cross-env": {},
	flock: { values: ["-w", "-E", "--timeout"], operands: 1 },
	nice: { values: ["-n", "--adjustment"] },
	ionice: { values: ["-c", "-n", "--class", "--classdata"] },
	stdbuf: { values: ["-i", "-o", "-e"] },
	timeout: { values: ["-s", "-k", "--signal", "--kill-after"], operands: 1 },
	xargs: { values: ["-I", "-n", "-P", "-L", "-d", "-a", "-E", "-s", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--arg-file"] },
};
/** package runners: `npx CMD`, `uv run CMD`; the words between, and their options that take a value */
const RUNNERS: Record<string, string[]> = {
	npx: [""],
	pnpx: [""],
	bunx: [""],
	uvx: [""],
	npm: ["exec", "x"],
	pnpm: ["exec", "dlx"],
	yarn: ["exec", "dlx"],
	bun: ["x"],
	uv: ["run", "tool run"],
	poetry: ["run"],
	pipx: ["run"],
	pipenv: ["run"],
	pdm: ["run"],
	hatch: ["run"],
	rye: ["run"],
	conda: ["run"],
	bundle: ["exec"],
	mise: ["exec", "x"],
};
const RUNNER_VALUED = ["-p", "--package", "-w", "--workspace", "--with", "--with-requirements", "--from", "--python", "-n", "--extra", "--group", "--project", "--directory", "--env-file", "--index-url", "--index", "--filter", "-F", "-C", "--prefix"];
/** what yarn and pnpm also run without "exec" */
const RELEASERS = /^(changeset|lerna|semantic-release|nx|release-it|np)$/;

const downloads = (items: Item[]): boolean =>
	items.some(
		(item) =>
			typeof item !== "string" &&
			item.words.some((word) => DOWNLOADERS.has(basename(literal(word) ?? "")) || word.some((p) => "commands" in p && downloads(p.commands))),
	);
const fetches = (word: ShellWord) => word.some((piece) => "commands" in piece && downloads(piece.commands));
/** Does something downloaded come in through the pipe? */
function fromDownload(command: Command): boolean {
	const chain: Command[] = [];
	let at = command.previous;
	for (; at && at.downloads === undefined; at = at.previous) chain.push(at);
	let found = at?.downloads ?? false;
	for (const one of chain.reverse()) one.downloads = found ||= downloads([one]);
	return found;
}
const UNSEEN = "runs a downloaded script without it being seen";

/** Options before the subcommand of git, gh, npm, ... are skipped, with their values. */
function subcommands(args: string[], valued: string[]): string[] {
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) i += valued.includes(args[i]) ? 2 : 1;
	return args.slice(i);
}

const GIT_VALUED = ["-C", "-c", "--git-dir", "--work-tree", "--namespace"];
/** git understands patterns itself, so quotes do not matter */
const pathspec = (text: string) => text.replace(/^:(\/|\(top\))/, "").replace(/\*/g, STAR).replace(/\?/g, ONE);

function gitDanger(args: string[], shell: Shell, place: Place): string | undefined {
	const [sub, ...rest] = subcommands(args, GIT_VALUED);
	const before = args.slice(0, args.length - rest.length - 1);
	const end = rest.indexOf("--");
	const flags = (end < 0 ? rest : rest.slice(0, end)).filter((a) => a.startsWith("-"));
	const short = (letter: string) => flags.some((a) => /^-[a-zA-Z]+$/.test(a) && a.includes(letter));
	const has = (...names: string[]) => flags.some((a) => names.includes(a.split("=")[0]));
	if (sub === "push") {
		if (has("--dry-run") || short("n")) return undefined;
		if (short("f") || has("--force", "--force-with-lease", "--mirror")) return "force push: rewrites history on the remote";
		if (short("d") || has("--delete", "--prune") || rest.some((a) => /^[+:]./.test(a))) return "rewrites or deletes a branch on the remote";
		return undefined;
	}
	// the rest only touches the repository it runs in, and a clone in scratch space can be made again
	let cwds = shell.cwds;
	before.forEach((a, i) => {
		if (a === "-C") cwds = absolutes(before[i + 1] ?? ".", { ...shell, cwds });
	});
	const real = (cwd: string) => (cwd.startsWith(ANY) ? undefined : locate(cwd, true));
	const scratch = cwds.every((cwd) => {
		const path = real(cwd);
		return path !== undefined && inTemp(path, place) && !within(place.workspace, path) && !within(path, place.workspace);
	});
	if (scratch) return undefined;
	const paths = (end < 0 ? rest : rest.slice(end + 1)).filter((a) => end >= 0 || !a.startsWith("-")).map(pathspec);
	const inner = { ...shell, cwds };
	const everything = paths.some((path) => {
		if (path === "" || /^\.?\/*$/.test(path) || BROAD.test(path)) return true;
		return spots(path, inner, true).some((spot) => (spot.kind === "path" || (spot.kind === "all" && !spot.maybe)) && within(spot.real, place.workspace));
	});
	const directory = (path: string) => statOf(path, inner, place)?.isDirectory() === true;

	if (sub === "reset" && has("--hard", "--merge")) return `git reset ${has("--hard") ? "--hard" : "--merge"} discards uncommitted changes`;
	if (sub === "clean" && (short("f") || has("--force")) && !short("n") && !has("--dry-run")) return paths.length && !everything ? undefined : "git clean deletes untracked files";
	const worktree = sub === "restore" && (!(has("--staged") || short("S")) || has("--worktree") || short("W"));
	if (sub === "checkout" || worktree) {
		if (everything) return `git ${sub} discards all uncommitted changes`;
		// "git checkout docs" may be a branch
		if (sub === "restore" || end >= 0) {
			const whole = paths.find(directory);
			if (whole !== undefined) return `git ${sub} discards all uncommitted changes in ${whole}`;
		}
	}
	if (sub === "checkout" && (short("f") || has("--force"))) return "git checkout --force discards uncommitted changes";
	if (sub === "switch" && (short("f") || has("--force", "--discard-changes"))) return "git switch discards uncommitted changes";
	if (sub === "stash" && rest[0] === "clear") return "deletes every stash";
	if (sub === "rm" && everything && !has("--cached") && !short("n") && !has("--dry-run")) return "git rm deletes every file";
	if (sub === "worktree" && rest[0] === "remove" && (short("f") || has("--force"))) {
		const gone = rest.slice(1).filter((a) => !a.startsWith("-"));
		return gone.every((path) => spots(path, inner).every((spot) => spot.kind === "path" && (inTemp(spot.real, place) || !exists(spot.real, place)))) ? undefined : "git worktree remove --force discards its uncommitted changes";
	}
	if (sub === "filter-branch" || sub === "filter-repo") return `git ${sub} rewrites history`;
	if (sub === "update-ref" && (short("d") || has("--delete"))) return "git update-ref deletes a branch or tag";
	if ((sub === "reflog" && rest[0] === "expire" && flags.some((a) => /^--expire(-unreachable)?=(now|all|0)/.test(a))) || (sub === "gc" && flags.some((a) => /^--prune=(now|all)/.test(a))))
		return "deletes commits that nothing points to for good";
	return undefined;
}

const DATABASES = /^(psql|mysql|mariadb|mongosh|mongo)$/;
const LOCALHOST = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/;
/** options that take a value and may come before a subcommand */
const VALUED: Record<string, string[]> = {
	docker: ["-f", "--file", "-p", "--project-name", "--project-directory", "--profile", "--env-file", "--context", "-c", "-H", "--host", "--config", "-l", "--log-level"],
	kubectl: ["-n", "--namespace", "--context", "--kubeconfig", "--cluster", "-s", "--server"],
	aws: ["--profile", "--region", "--endpoint-url", "--output"],
	gcloud: ["--project", "--account", "--configuration"],
	gh: ["-R", "--repo"],
	helm: ["-n", "--namespace", "--kube-context", "--kubeconfig"],
};
VALUED.podman = VALUED["docker-compose"] = VALUED.docker;
VALUED.oc = VALUED.kubectl;

/** Publishing, and deleting what is not on this machine or not in files. */
function serviceDanger(name: string, all: string[], stdin?: string): string | undefined {
	const args = name === "cargo" && all[0]?.startsWith("+") ? all.slice(1) : all;
	const valued = VALUED[name] ?? ["-C", "--prefix", "--filter", "-w", "--workspace", "-F", "--cwd", "--config"];
	const [a = "", ...rest] = subcommands(args, valued);
	const [b = "", ...more] = subcommands(rest, valued);
	const has = (...names: string[]) => args.some((x) => names.includes(x.split("=")[0]) && !/=(false|none)$/.test(x));
	const recursive = has("--recursive") || args.some((x) => /^-[a-zA-Z]*[rR]/.test(x));
	const value = (...names: string[]) => {
		const at = args.findIndex((x) => names.includes(x.split("=")[0]));
		return at < 0 ? undefined : args[at].includes("=") ? args[at].slice(args[at].indexOf("=") + 1) : args[at + 1];
	};
	if (has("--dry-run", "--dryrun", "--help", "-help")) return undefined;

	if (/^(docker|podman|docker-compose)$/.test(name)) {
		const [group, verb, options] = name === "docker-compose" ? ["compose", a, rest] : [a, b, more];
		const pushed = a === "push" ? rest.filter((x) => !x.startsWith("-")) : a === "image" && b === "push" ? more.filter((x) => !x.startsWith("-")) : undefined;
		if (pushed) return pushed.length && LOCALHOST.test(pushed[0]) ? undefined : `${name} push publishes an image`;
		if (group === "compose" && verb === "push") return `${name} push publishes an image`;
		if (/^(build|buildx)$/.test(a) && has("--push")) return LOCALHOST.test(value("-t", "--tag") ?? "") ? undefined : `${name} build --push publishes an image`;
		if ((group === "volume" && /^(rm|remove|prune)$/.test(verb)) || (group === "system" && verb === "prune" && has("--volumes"))) return "deletes container volumes and the data in them";
		if (group === "compose" && verb === "down" && options.some((x) => x === "--volumes" || /^-[a-z]*v/.test(x))) return "deletes container volumes and the data in them";
		return undefined;
	}
	if (name === "gh") {
		if (a === "release" && /^(create|delete|upload|edit)$/.test(b)) return `gh release ${b} changes what others see`;
		if (a === "repo" && /^(delete|archive)$/.test(b)) return `gh repo ${b} changes what others see`;
		if (a === "repo" && b === "create" && has("--public") && has("--push", "--source", "-s")) return "publishes this repository";
		if (a === "repo" && b === "edit" && value("--visibility") === "public") return "makes a repository public";
		if (a === "pr" && b === "merge") return "merges a pull request";
		if (a === "api" && (/^delete$/i.test(value("-X", "--method") ?? "") || args.some((x) => /^-XDELETE$/i.test(x)))) return "deletes something on GitHub";
		return undefined;
	}
	const publishes =
		(/^(npm|pnpm|yarn|bun)$/.test(name) &&
			(/^(publish|unpublish|deprecate)$/.test(a) || ((a === "npm" || a === "-r" || a === "recursive") && b === "publish") || (a === "dist-tag" && /^(add|rm)$/.test(b)))) ||
		(name === "cargo" && /^(publish|yank)$/.test(a)) ||
		(/^(poetry|uv|hatch|flit|pdm|rye|vsce|ovsx|maturin|changeset|lerna)$/.test(name) && a === "publish") ||
		(name === "semantic-release" && !has("-d")) ||
		(name === "nx" && a === "release") ||
		(name === "goreleaser" && a === "release" && !has("--snapshot")) ||
		(name === "twine" && a === "upload") ||
		(/^python[\d.]*$/.test(name) && args[0] === "-m" && args[1] === "twine" && args[2] === "upload") ||
		(name === "gem" && /^(push|yank)$/.test(a)) ||
		(name === "helm" && a === "push") ||
		(/^(mvn|mvnw)$/.test(name) && args.includes("deploy")) ||
		(/^(gradle|gradlew)$/.test(name) && args.some((x) => /(^|:)publish(?!\w*ToMavenLocal)/.test(x))) ||
		(/^(hf|huggingface-cli)$/.test(name) && (/^upload/.test(a) || (/^(repo|bucket)s?$/.test(a) && /^(delete|rm)$/.test(b))));
	if (publishes) return LOCALHOST.test(value("--registry", "--repository-url", "--publish-url", "--index") ?? "") ? undefined : `${name} publishes or removes something public`;
	if (
		(/^(vercel|netlify)$/.test(name) && has("--prod", "--production")) ||
		(name === "wrangler" && /^(deploy|publish|delete)$/.test(a)) ||
		(name === "firebase" && a === "deploy") ||
		(/^(fly|flyctl)$/.test(name) && /^(deploy|destroy)$/.test(a))
	)
		return `${name} changes what is live`;

	if (/^(terraform|tofu|terragrunt)$/.test(name) && /^(apply|destroy)$/.test(a)) return a === "destroy" || has("-destroy") ? "destroys infrastructure" : "changes infrastructure";
	if ((name === "pulumi" && /^(up|update|destroy)$/.test(a)) || (name === "cdk" && /^(deploy|destroy)$/.test(a))) return "changes infrastructure";
	if (/^(kubectl|oc)$/.test(name) && /^(delete|drain)$/.test(a)) return `${name} ${a} removes things from the cluster`;
	if (name === "helm" && /^(uninstall|delete)$/.test(a)) return "removes a release from the cluster";
	if (
		(name === "aws" && (a === "s3" ? (b === "rm" && recursive) || b === "rb" || (b === "sync" && has("--delete")) : /^(delete|terminate|remove|purge)-/.test(b))) ||
		(name === "gsutil" && ((a === "rm" && (recursive || args.some((x) => x.includes("**")))) || a === "rb" || (a === "rsync" && rest.some((x) => /^-[a-zA-Z]*d/.test(x))))) ||
		(name === "gcloud" && ((a === "storage" && b === "rm" && recursive) || [a, b, ...more].some((x) => x === "delete"))) ||
		(name === "az" && args.some((x) => /^(delete|delete-batch|purge)$/.test(x))) ||
		(name === "rclone" && /^(sync|delete|purge)$/.test(a)) ||
		(name === "s3cmd" && ((/^(del|rm)$/.test(a) && recursive) || a === "rb")) ||
		(name === "mc" && (a === "rb" || (a === "rm" && recursive)))
	)
		return `${name} deletes things in the cloud`;

	const drops = /\bdrop\s+(table|database|schema|user|role|owned)\b|\btruncate\s+(table\s+)?\w|\.dropDatabase\(/i;
	if (DATABASES.test(name) && drops.test(`${args.join(" ")}\n${stdin ?? ""}`)) return "deletes data in a database";
	if (name === "dropdb" || (name === "mysqladmin" && args.includes("drop")) || (name === "redis-cli" && args.some((x) => /^flush(all|db)$/i.test(x)))) return "deletes data in a database";
	if (name === "prisma" && ((a === "migrate" && b === "reset") || (a === "db" && b === "push" && has("--force-reset", "--accept-data-loss")))) return "deletes data in a database";
	if (name === "crontab" && args.some((x) => /^-[a-z]*r/.test(x))) return "deletes your crontab";
	return undefined;
}

/** What a shell would read from its standard input, if the command says. */
function stdinText(command: Command, shell: Shell, place: Place, depth = 0): string | undefined {
	if (command.heredoc !== undefined) return command.heredoc;
	const here = command.redirects.find((r) => r.op === "<<<");
	if (here) return expand(here.target, shell, place).map(decode).join("\n");
	const last = command.previous;
	if (!last || depth > MAX_NESTING) return undefined;
	step(place, last.words.length);
	const [name, ...args] = last.words.map((word) => expand(word, shell, place).map(decode).join(" "));
	if (name === "echo" || name === "printf") return args.filter((a) => !/^-[neE]+$/.test(a)).join(" ").replace(/\\n/g, "\n");
	if (name === "tee" || (name === "cat" && args.every((a) => a.startsWith("-")))) return stdinText(last, shell, place, depth + 1);
	return undefined;
}

/** The value of an option in any of its spellings: -o F, -oF, -fsSLo F, --output F, --output=F. */
function optionValues(values: string[][], letter: string, long: string): string[] {
	const found: string[] = [];
	const short = new RegExp(`^-[a-zA-Z]*${letter}$`);
	values.forEach((alternatives, i) => {
		for (const text of alternatives) {
			if (text === long || short.test(text)) found.push(...(values[i + 1] ?? []));
			else if (text.startsWith(`${long}=`)) found.push(text.slice(long.length + 1));
			else if (text.startsWith(`-${letter}`)) found.push(text.slice(2));
		}
	});
	return found.filter((value) => value !== "-");
}

/** One simple command, with wrappers peeled off. `known`: the words, expanded already. */
function commandDanger(command: Command, words: ShellWord[], shell: Shell, place: Place, depth: number, wrapped = 0, known?: string[][]): string | undefined {
	step(place, words.length);
	if (wrapped > MAX_NESTING) throw new TooLong();
	// a command kept in a variable: CMD="rm -rf"; $CMD x
	if (words[0]?.length === 1 && "name" in words[0][0] && !words[0][0].quoted) {
		const parts = parameterOf(words[0][0], shell, place);
		if (parts.length === 1 && /\s/.test(parts[0])) words = [...parts[0].trim().split(/\s+/).map((text): ShellWord => [{ values: [text] }]), ...words.slice(1)];
	}
	const values = known ?? words.map((word) => expand(word, shell, place));
	const texts = values.map((value) => decode(value[0]));
	const name = basename(texts[0] ?? "");
	const args = texts.slice(1);
	const flags = values.slice(1, args.includes("--") ? args.indexOf("--") + 1 : undefined).flatMap((value) => value.filter((text) => text.startsWith("-")));
	const operands = (valued: string[] = []): string[][] => {
		const end = args.indexOf("--");
		return values
			.slice(1)
			.filter((_value, i) => (end >= 0 && i > end) || (i !== end && !valued.includes(args[i - 1] ?? "")))
			.map((value, _i) => value.filter((text) => end >= 0 || !text.startsWith("-")))
			.filter((value) => value.length);
	};
	const nested = (source: string, change: Partial<Shell> = {}, where = place) => {
		if (depth < 6) check(parseShell(source), fork(shell, change), where, depth + 1);
	};

	if (/^(su|pkexec)$/.test(name)) return "runs as root";

	if (Object.hasOwn(WRAPPERS, name)) {
		const wrapper = WRAPPERS[name];
		if (name === "sudo" || name === "doas") place.found.add("runs as root");
		if (name === "command" && args.some((a) => a === "-v" || a === "-V")) return undefined;
		let i = 1;
		let from = shell;
		let placeholder: string | undefined;
		let listed = false;
		while (i < words.length && (texts[i].startsWith("-") || (/env$/.test(name) && /^\w+=/.test(texts[i])))) {
			const option = texts[i];
			if (name === "env" && (option === "-C" || option === "--chdir")) {
				from = fork(shell);
				moveTo(values[i + 1] ?? [], from);
			}
			if (name === "xargs") {
				if (option === "-I") placeholder = texts[i + 1];
				else if (/^-I./.test(option)) placeholder = option.slice(2);
				else if (/^(-i|--replace)$/.test(option)) placeholder = "{}";
				else if (/^(-a|--arg-file)/.test(option)) listed = true;
			}
			i++;
			if (option === "--") break;
			if (wrapper.values?.includes(option)) i++;
		}
		i += wrapper.operands ?? 0;
		if (i >= words.length) return undefined;
		let inner = words.slice(i);
		if (name === "xargs") {
			const last = command.previous;
			inner = fill(inner, placeholder, last && !listed ? produced(last, shell, place) : [ANY]);
		}
		if (name === "flock" && texts[i] === "-c") {
			nested(texts[i + 1] ?? "");
			return undefined;
		}
		return commandDanger(name === "xargs" ? { ...command, previous: undefined } : command, inner, from, place, depth, wrapped + 1, name !== "xargs" && from === shell ? values.slice(i) : undefined);
	}

	const start = runnerCommand(name, texts);
	if (start !== undefined && start < words.length) {
		const run = texts[start].replace(/^@changesets\/cli/, "changeset").replace(/(.)@[^/]*$/, "$1");
		return commandDanger(command, [[{ text: run, quoted: true }], ...words.slice(start + 1)], shell, place, depth, wrapped + 1, [[run], ...values.slice(start + 1)]);
	}

	if (shell.functions.has(name) && depth < 6) {
		const given = values.slice(1);
		const inner: Shell = { ...shell, vars: new Map(shell.vars) };
		for (let i = 1; i <= 9; i++) inner.vars.set(String(i), given[i - 1] ?? [""]);
		for (const all of ["@", "*"]) inner.vars.set(all, given.length ? given.flat() : [""]);
		check(shell.functions.get(name) as Item[], inner, place, depth + 1);
		// what it set stays set, and so does where it went
		for (const [key, value] of inner.vars) if (!/^[1-9@*]$/.test(key)) shell.vars.set(key, value);
		shell.cwds = inner.cwds;
		return undefined;
	}
	if (values[0]?.some((text) => text.includes("/") && absolutes(text, shell).some((path) => shell.fetched.has(resolve(path))))) return UNSEEN;

	if (/^(mkfs(\..+)?|mke2fs|mkswap|wipefs|blkdiscard)$/.test(name)) return "formats a disk";
	if (/^(fdisk|sfdisk|cfdisk|parted|sgdisk)$/.test(name) && !args.some((a) => ["-l", "--list", "-p", "--print", "print"].includes(a))) return "changes disk partitions";
	if (/^(shutdown|reboot|poweroff|halt)$/.test(name) || (name === "systemctl" && /^(poweroff|reboot|halt|kexec)$/.test(args[0] ?? ""))) return "shuts the machine down";

	if (/^(rm|unlink|shred|rimraf)$/.test(name)) {
		if (args.includes("--help") || args.includes("--version")) return undefined;
		const recursive = name === "rimraf" || (name === "rm" && flags.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a)));
		for (const target of operands().flat()) {
			const danger = deleteDanger(target, shell, place, recursive);
			if (danger) return `${recursive ? "recursively deletes" : "deletes"} ${danger}`;
		}
		return undefined;
	}

	if (name === "find" || name === "fd" || name === "fdfind") {
		const parts = name === "find" ? findParts(values) : { ...fdParts(values), deletes: false };
		for (const [from, to] of parts.runs) {
			const inner = words.slice(from, to);
			const placeholder = name === "find" || inner.some((word) => literal(word)?.includes("{}")) ? "{}" : undefined;
			const danger = inner.length ? commandDanger({ ...command, previous: undefined }, fill(inner, placeholder, parts.values), shell, place, depth, wrapped + 1) : undefined;
			if (danger) return danger;
		}
		if (!parts.deletes) return undefined;
		for (const value of parts.values) {
			const danger = deleteDanger(value, shell, place, true);
			if (danger) return `find deletes ${danger}`;
		}
		return undefined;
	}

	if (name === "chmod" || name === "chown" || name === "chgrp") {
		if (!flags.some((a) => a === "--recursive" || /^-[a-zA-Z]*R/.test(a))) return undefined;
		const [mode, ...targets] = operands();
		// giving yourself more access breaks nothing
		if (name === "chmod" && /^u\+[rwxX]+$/.test(mode?.[0] ?? "")) return undefined;
		for (const spot of targets.flat().flatMap((target) => spots(target, shell, true)))
			if (spot.kind !== "unknown" && foreign(spot.real, place)) return `${name} -R on ${spot.kind === "some" ? spot.label : spot.real}, outside the workspace`;
		return undefined;
	}

	if (name === "rsync") {
		if (!args.some((a) => a.startsWith("--delete") || a === "--del" || a === "--remove-source-files")) return undefined;
		const dest = operands().pop();
		if (args.includes("--dry-run") || flags.some((a) => /^-[a-zA-Z]*n/.test(a)) || !dest) return undefined;
		if (/^[^/]*:/.test(dest[0])) return "rsync --delete removes files on another machine";
		for (const spot of dest.flatMap((target) => spots(target, shell, true)))
			if (spot.kind !== "unknown" && foreign(spot.real, place) && !isCache(spot.real, place) && exists(spot.kind === "some" ? spot.base : spot.real, place))
				return `rsync --delete into ${spot.real}, outside the workspace`;
		return undefined;
	}

	if (name === "dd") {
		const of = values.flat().filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
		if (of.some((path) => path.startsWith("/dev/") && !/^\/dev\/(null|zero|stdout|stderr|fd\/|shm\/)/.test(path))) return `writes to the device ${of[0]}`;
		const danger = overwriteDanger(of, shell, place);
		return danger && `overwrites ${danger}`;
	}

	if (/^(cp|mv|ln|install)$/.test(name)) {
		let files = operands(name === "install" ? ["-m", "-o", "-g", "--mode", "--owner", "--group"] : ["-S"]);
		if (name === "install" && flags.some((a) => a === "--directory" || /^-[a-zA-Z]*d/.test(a))) return undefined;
		const into = optionValues(values.slice(1), "t", "--target-directory");
		const dest = into.length ? into : (files.pop() ?? []);
		files = files.filter((file) => file[0] !== into[0]);
		if (name === "mv") {
			for (const file of files.flat()) {
				const danger = moveDanger(file, shell, place);
				if (danger) return danger;
			}
		}
		if (/^(cp|mv)$/.test(name) && flags.some((a) => a === "--no-clobber" || /^-[a-zA-Z]*n/.test(a))) return undefined;
		// without -f, ln does not replace anything
		if (name === "ln" && !flags.some((a) => a === "--force" || /^-[a-zA-Z]*f/.test(a))) return undefined;
		for (const file of files.flat()) {
			const danger = overwriteDanger(dest, shell, place, file, name !== "ln");
			if (danger) return `overwrites ${danger}`;
		}
		return undefined;
	}

	const written =
		name === "truncate" || (name === "tee" && !flags.some((a) => a === "--append" || /^-[a-z]*a/.test(a)))
			? operands(["-s", "--size", "-r"]).flat()
			: name === "curl"
				? optionValues(values.slice(1), "o", "--output")
				: name === "wget"
					? optionValues(values.slice(1), "O", "--output-document")
					: name === "sort"
						? optionValues(values.slice(1), "o", "--output")
						: [];
	if (written.length) {
		const danger = overwriteDanger(written, shell, place);
		if (danger) return `overwrites ${danger}`;
		if (DOWNLOADERS.has(name)) for (const file of written) for (const path of absolutes(file, shell)) shell.fetched.add(resolve(path));
	}
	if (DOWNLOADERS.has(name))
		for (const { op, target } of command.redirects) if (op === ">" || op === ">|") for (const path of expand(target, shell, place).flatMap((file) => absolutes(file, shell))) shell.fetched.add(resolve(path));

	if (name === "tar" || name === "unzip") {
		if (name === "tar" && !args.some((a, i) => a === "--extract" || a === "--get" || ((i === 0 || /^-[a-zA-Z]/.test(a)) && /^-?[a-zA-Z]*x/.test(a)))) return undefined;
		const into = name === "tar" ? optionValues(values.slice(1), "C", "--directory") : optionValues(values.slice(1), "d", "--d");
		for (const spot of into.flatMap((path) => spots(path, shell, true)))
			if (spot.kind === "path" && (spot.real === place.home || spot.real === "/")) return `unpacks over ${spot.real === "/" ? "/" : "your home directory"}`;
		return undefined;
	}

	const reads = () => stdinText(command, shell, place);
	if (SHELLS.has(name) || INTERPRETERS.test(name)) {
		const isShell = SHELLS.has(name);
		// only checks the syntax
		if (isShell && args.some((a) => /^-[a-z]*n[a-z]*$/.test(a))) return undefined;
		const code = isShell
			? /^-[a-z]*c$/
			: name.startsWith("python")
				? /^-[a-zA-Z]*[cm]$/
				: name === "node"
					? /^(-e|-p|-pe|--eval|--print)(=|$)/
					: name === "php"
						? /^-r$/
						: /^-[a-zA-Z0-9]*[eE]$/;
		const inline = args.findIndex((a) => code.test(a));
		const script = args.findIndex((a) => !a.startsWith("-"));
		const fromStdin = inline < 0 && (script < 0 || args.slice(0, script).some((a) => a === "-" || (isShell && /^-[a-z]*s$/.test(a))));
		if (fromStdin) {
			if (fromDownload(command) || command.redirects.some((r) => r.op.startsWith("<") && fetches(r.target))) return UNSEEN;
			const read = isShell ? reads() : undefined;
			if (read !== undefined) nested(read);
		} else if (inline < 0 && script >= 0) {
			if (fetches(words[1 + script]) || values[1 + script].some((file) => absolutes(file, shell).some((path) => shell.fetched.has(resolve(path))))) return UNSEEN;
		} else if (isShell && words[2 + inline]) {
			if (fetches(words[2 + inline])) return UNSEEN;
			const given = values.slice(3 + inline);
			const vars = new Map(shell.vars);
			given.forEach((value, i) => vars.set(String(i), value));
			if (given.length > 1) for (const all of ["@", "*"]) vars.set(all, given.slice(1).flat());
			for (const source of values[2 + inline].slice(0, 8)) nested(decode(source), { vars });
		}
		return serviceDanger(name, args);
	}
	if (name === "eval" || name === "source" || name === ".") {
		if (words.slice(1).some(fetches) || values.slice(1).flat().some((file) => absolutes(file, shell).some((path) => shell.fetched.has(resolve(path))))) return UNSEEN;
		if (name === "eval") nested(args.join(" "));
		return undefined;
	}

	if (name === "ssh") {
		let i = 0;
		while (i < args.length && args[i].startsWith("-")) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i]) ? 2 : 1;
		const remote = args.slice(i + 1).join(" ");
		const read = reads();
		// where it lands on the other machine is unknown
		const there: Place = { ...place, remote: true, workspace: "/\uE00F", home: "/home/\uE00F", temps: ["/tmp", "/var/tmp"] };
		const change: Partial<Shell> = { cwds: [ANY], previous: [ANY], functions: new Map(), fetched: new Set(), vars: new Map() };
		if (depth < 6) {
			const items = parseShell(remote || read || "");
			// ssh host bash -s <<EOF
			for (const item of items) if (remote && read !== undefined && typeof item !== "string") item.heredoc ??= read;
			check(items, fork(shell, change), there, depth + 1);
		}
		return undefined;
	}

	return name === "git" ? gitCommand(values, args, shell, place, nested) : serviceDanger(name, args, DATABASES.test(name) ? reads() : undefined);
}

function gitCommand(values: string[][], args: string[], shell: Shell, place: Place, nested: (source: string) => void): string | undefined {
	const [sub, each, ...rest] = subcommands(args, GIT_VALUED);
	if (sub === "submodule" && each === "foreach") {
		nested(rest.filter((a) => !/^(--recursive|--quiet)$/.test(a)).join(" "));
		return undefined;
	}
	return gitDanger(values.slice(1).flat(), shell, place);
}

/** Where the command starts that `npx`, `uv run`, ... run. */
function runnerCommand(name: string, texts: string[]): number | undefined {
	if (!Object.hasOwn(RUNNERS, name)) return undefined;
	const skip = (from: number) => {
		while (from < texts.length && texts[from].startsWith("-")) from += RUNNER_VALUED.includes(texts[from]) ? 2 : 1;
		return from;
	};
	const first = skip(1);
	if (/^(yarn|pnpm)$/.test(name) && RELEASERS.test(texts[first] ?? "")) return first;
	for (const verb of RUNNERS[name]) {
		if (verb === "") return first;
		const parts = verb.split(" ");
		if (parts.every((part, i) => texts[first + i] === part)) return skip(first + parts.length);
	}
	return undefined;
}

// ---- a whole script ----

/** Leading `if`, `then`, `{`, ... */
function withoutKeywords(words: ShellWord[]): { words: ShellWord[]; keywords: string[] } {
	const keywords: string[] = [];
	while (keywords.length < words.length) {
		const [piece, more] = words[keywords.length];
		if (more || !("text" in piece) || piece.quoted || !KEYWORDS.has(piece.text)) break;
		keywords.push(piece.text);
	}
	return { words: words.slice(keywords.length), keywords };
}

/** Take the leading X=... and the X=... of export, local, ...; returns what is left to run. */
function assignments(words: ShellWord[], shell: Shell, place: Place): ShellWord[] {
	const assign = (word: ShellWord): boolean => {
		const first = word[0];
		const match = first && "text" in first && !first.quoted ? /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?)=/.exec(first.text) : null;
		if (!match) return false;
		const array = !!word[1] && "array" in word[1];
		const value = expand([{ text: (first as { text: string }).text.slice(match[0].length), quoted: false }, ...word.slice(1)], shell, place);
		const before = shell.vars.get(match[1]);
		if (match[2] || (match[3] && array)) shell.vars.set(match[1], union(before ?? [], value));
		else if (match[3]) shell.vars.set(match[1], before ? union([], before.flatMap((a) => value.map((b) => a + b))) : [ANY]);
		else shell.vars.set(match[1], value);
		return true;
	};
	while (words.length && assign(words[0])) words = words.slice(1);
	if (words.length && /^(export|local|declare|readonly|typeset)$/.test(literal(words[0]) ?? "")) {
		words.slice(1).forEach(assign);
		return [];
	}
	if (words.length && literal(words[0]) === "unset") {
		for (const word of words.slice(1)) shell.vars.set(literal(word) ?? "", [""]);
		return [];
	}
	return words;
}

function moveTo(targets: string[], shell: Shell) {
	const next = targets.flatMap((target) =>
		target.startsWith(ANY) ? [ANY] : absolutes(target, shell).map((path) => (path.startsWith(ANY) || path.length > 4096 ? ANY : MARKS.test(path) ? path : (locate(path, true) ?? ANY))),
	);
	shell.previous = shell.cwds;
	shell.cwds = next.length ? union([], next).slice(0, 16) : shell.cwds;
}

/** cd, pushd and popd; false if it is something else. */
function changeDirectory(words: ShellWord[], shell: Shell, place: Place): boolean {
	const head = literal(words[0]);
	if (head === "popd") {
		moveTo(shell.previous, shell);
		return true;
	}
	if (head !== "cd" && head !== "pushd") return false;
	const args = words.slice(1).filter((word) => !/^(-[LPe]+|--)$/.test(literal(word) ?? ""));
	moveTo(!args.length ? [place.home] : literal(args[0]) === "-" ? shell.previous : expand(args[0], shell, place), shell);
	return true;
}

/** A function defined at items[at]: its body, and the last item of it. */
function functionAt(items: Item[], at: number): { name: string; body: Item[]; end: number } | undefined {
	const head = items[at];
	if (typeof head === "string") return undefined;
	const first = literal(head.words[0] ?? []);
	let next = at + 1;
	let name = first;
	const body: Item[] = [];
	if (first === "function" && head.words.length > 1) {
		name = literal(head.words[1]);
		if (head.words.length > 2) body.push({ ...head, words: head.words.slice(2) });
		else if (items[next] === "(" && items[next + 1] === ")") next += 2;
	} else {
		if (head.words.length !== 1 || items[next] !== "(" || items[next + 1] !== ")") return undefined;
		next += 2;
	}
	if (!name) return undefined;
	let level = 0;
	const count = (item: Item) => {
		if (item === "(") level++;
		else if (item === ")") level--;
		else if (item !== ";;") for (const keyword of withoutKeywords(item.words).keywords) level += keyword === "{" ? 1 : keyword === "}" ? -1 : 0;
	};
	if (body.length) count(body[0]);
	while (next < items.length && (level > 0 || !body.length)) {
		body.push(items[next]);
		count(items[next++]);
	}
	return { name, body, end: next - 1 };
}

interface Frame {
	kind: "sub" | "if" | "case" | "loop";
	before: Pick<Shell, "cwds" | "vars">;
	/** how each branch left things */
	ends: Pick<Shell, "cwds" | "vars">[];
	/** the pattern of a case branch comes next */
	pattern?: boolean;
	otherwise?: boolean;
	/** what `read` gets in this loop */
	input?: string[];
}

/** Add what a script does that should be confirmed to place.found. */
function check(items: Item[], shell: Shell, place: Place, depth: number): void {
	const frames: Frame[] = [];
	const traps: { source: string; shell: Shell }[] = [];
	/** the variables before the first && or || of this list of commands */
	let chain: Map<string, string[]> | undefined;
	const state = () => {
		step(place, shell.vars.size / 4);
		return { cwds: shell.cwds, vars: new Map(shell.vars) };
	};
	const merge = (states: Frame["ends"]) => {
		const vars = new Map<string, string[]>();
		for (const one of states) step(place, one.vars.size / 4);
		for (const one of states) for (const [key, value] of one.vars) vars.set(key, vars.has(key) && vars.get(key) !== value ? union(vars.get(key) as string[], value) : value);
		shell.vars = vars;
		shell.cwds = states.reduce((all: string[], one) => union(all, one.cwds), []);
		chain = undefined;
	};
	const open = (kind: Frame["kind"], more: Partial<Frame> = {}) => frames.push({ kind, before: state(), ends: [], ...more });
	const branch = () => {
		const frame = frames[frames.length - 1];
		if (!frame) return;
		frame.ends.push(state());
		merge([frame.before]);
	};
	const close = (kind: Frame["kind"]) => {
		const at = frames.findLastIndex((frame) => frame.kind === kind);
		if (at < 0) return;
		const [frame] = frames.splice(at);
		if (kind === "sub") {
			shell.vars = frame.before.vars;
			shell.cwds = frame.before.cwds;
			chain = undefined;
		} else merge([...(kind === "if" && frame.otherwise ? [] : [frame.before]), ...frame.ends, state()]);
	};
	/** What `read` gets from this command's input. */
	const input = (command: Command): string[] | undefined => {
		for (const { op, target } of command.redirects) {
			if (op === "<<<") return expand(target, shell, place).flatMap((text) => text.split(/\s+/));
			if (op === "<") return target.some((piece) => "commands" in piece) ? expand(target, shell, place) : [ANY];
		}
		if (command.heredoc !== undefined) return union([], command.heredoc.split("\n"));
		const last = command.previous;
		return last && produced(last, shell, place);
	};

	/** The `done` of the loop that starts at an item: `done < list` is what the loop reads. */
	let ends: Map<number, Command> | undefined;
	const loopEnd = (start: number): Command | undefined => {
		if (!ends) {
			ends = new Map();
			const loops: number[] = [];
			items.forEach((item, i) => {
				if (typeof item === "string") return;
				const { words, keywords } = withoutKeywords(item.words);
				for (const keyword of keywords) {
					if (keyword === "while" || keyword === "until") loops.push(i);
					else if (keyword === "done") {
						const start = loops.pop();
						if (start !== undefined) ends?.set(start, item);
					}
				}
				if (/^(for|select)$/.test(literal(words[0] ?? []) ?? "")) loops.push(i);
			});
		}
		return ends.get(start);
	};

	for (let at = 0; at < items.length; at++) {
		const item = items[at];
		step(place);
		const top = frames[frames.length - 1];
		if (item === "(") {
			if (!top?.pattern) open("sub");
			continue;
		}
		if (item === ")") {
			if (top?.pattern) top.pattern = false;
			else close("sub");
			continue;
		}
		if (item === ";;") {
			if (top?.kind === "case") {
				branch();
				top.pattern = true;
			}
			continue;
		}
		const defined = top?.pattern ? undefined : functionAt(items, at);
		if (defined) {
			shell.functions.set(defined.name, defined.body);
			at = defined.end;
			continue;
		}
		const { words: rest, keywords } = withoutKeywords(item.words);
		if (top?.pattern && !keywords.includes("esac")) continue;

		if (item.chained) chain ??= state().vars;
		else if (chain) {
			for (const [key, before] of chain) if (shell.vars.get(key) !== before) shell.vars.set(key, union(before, shell.vars.get(key) ?? []));
			chain = undefined;
		}

		// substitutions run first
		for (const word of [...item.words, ...item.redirects.map((r) => r.target)]) {
			for (const piece of word) {
				if (!("commands" in piece) || depth >= 12) continue;
				step(place, shell.vars.size / 4);
				check(piece.commands, fork(shell), place, depth + 1);
			}
		}

		const loop = (): Partial<Frame> => {
			const end = loopEnd(at);
			return { input: (end && input({ ...end, previous: undefined })) ?? input(item) };
		};
		for (const keyword of keywords) {
			if (keyword === "if") open("if");
			else if (keyword === "elif" || keyword === "else") {
				branch();
				if (keyword === "else" && frames.length) frames[frames.length - 1].otherwise = true;
			} else if (keyword === "fi") close("if");
			else if (keyword === "while" || keyword === "until") open("loop", loop());
			else if (keyword === "done") close("loop");
			else if (keyword === "esac") close("case");
		}

		const words = assignments(rest, shell, place);
		for (const { op, target } of item.redirects) {
			if (!/^(>|>\||&>|>&|<>)$/.test(op)) continue;
			const danger = overwriteDanger(expand(target, shell, place), shell, place);
			if (danger) place.found.add(`overwrites ${danger}`);
		}
		if (!words.length) continue;
		const head = literal(words[0]);
		if (head === "case") {
			open("case", { pattern: true });
			continue;
		}
		if ((head === "for" || head === "select") && words.length > 1) {
			const name = literal(words[1]);
			const list = words.length > 2 ? words.slice(3).flatMap((word) => expand(word, shell, place)) : [ANY];
			open("loop", loop());
			if (name) shell.vars.set(name, union([], list));
			continue;
		}
		if (head === "read" || head === "mapfile" || head === "readarray") {
			const lines = input(item) ?? frames.findLast((frame) => frame.input)?.input ?? [ANY];
			const valued = head === "read" ? /^-[a-z]*[pdnNtui]$/ : /^-[a-z]*[dnOsuCc]$/;
			words.slice(1).forEach((word, i) => {
				const name = literal(word);
				if (name && !name.startsWith("-") && !valued.test(literal(words[i]) ?? "")) shell.vars.set(name, lines);
			});
			continue;
		}
		if (head === "trap") {
			const source = words[1] && literal(words[1]);
			if (source && !source.startsWith("-")) traps.push({ source, shell });
			continue;
		}
		const stays = shell.cwds;
		if (changeDirectory(words, shell, place)) {
			// "cd missing; rm -rf *" stays where it was
			const next = items[at + 1];
			if (depth === 0 && at === 0 && typeof next === "object" && !next.chained && !place.remote && shell.cwds.some((cwd) => !MARKS.test(cwd) && !exists(cwd, place))) shell.cwds = union(shell.cwds, stays);
			continue;
		}
		const danger = commandDanger(item, words, shell, place, depth);
		if (danger) place.found.add(danger);
	}
	for (const trap of traps) if (depth < 6) check(parseShell(trap.source), fork(trap.shell, { unsetIsEmpty: true }), place, depth + 1);
}

function placeOf(cwd: string): Place {
	const physical = (path: string) => {
		try {
			return physicalPath(resolve(path));
		} catch {
			return resolve(path);
		}
	};
	return { workspace: physical(cwd), home: physical(homedir()), temps: [...new Set([tmpdir(), "/tmp", "/var/tmp", "/dev/shm"].map(physical))], found: new Set(), work: { done: 0 } };
}

/** Everything about this command that auto mode asks about; empty: it just runs. */
export function dangers(command: string, cwd: string): string[] {
	if (command.length > MAX_LENGTH) return [TOO_LONG];
	located.clear();
	const place = placeOf(cwd);
	const shell: Shell = { cwds: [place.workspace], previous: [ANY], vars: new Map(), functions: new Map(), fetched: new Set() };
	try {
		check(parseShell(command.replace(/[\uE000-\uE00F]/g, "?")), shell, place, 0);
	} catch (error) {
		// never run what was only partly looked at; a RangeError is nesting too deep for the stack
		if (!(error instanceof TooLong || error instanceof RangeError)) throw error;
		place.found.add(TOO_LONG);
	}
	return [...place.found];
}

/** Why auto mode asks before running this command; undefined: it just runs. */
export function destructive(command: string, cwd: string): string | undefined {
	return dangers(command, cwd).join("; ") || undefined;
}

/** Auto mode's policy for one tool call. File edits never ask: the user can see and undo them. */
function decideAuto(toolName: string, input: Record<string, unknown>, cwd: string): Decision {
	if (toolName !== "bash" && toolName !== "powershell") return ALLOW;
	try {
		const command = typeof input.command === "string" ? input.command : "";
		const reasons = dangers(command, cwd);
		return reasons.length ? { action: "ask", reason: reasons.join("; "), reasons, key: `bash:${cwd}\n${command}` } : ALLOW;
	} catch (error: any) {
		return { action: "ask", reason: `cannot check: ${error.message}` };
	}
}

// ---------------------------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------------------------

export interface Decision {
	action: "allow" | "ask" | "block";
	/** why it asks or blocks */
	reason: string;
	/** the same, one by one, if there can be several */
	reasons?: string[];
	/** what "yes for this session" remembers; absent: it must be asked every time */
	key?: string;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const PROTECTED_TEXT = /\.git(?![\w-])|\.pi(?![\w-])|\.(bash|zsh|profile|kshrc|cshrc|tcshrc)|config\.fish/i;
/** harmless by themselves; codemode's and tool_search's inner calls are checked like any other */
const UNGATED_TOOLS = new Set(["codemode", "tool_search", "todo"]);
const ALLOW: Decision = { action: "allow", reason: "" };

export function decide(mode: Mode, toolName: string, input: Record<string, unknown>, cwd: string): Decision {
	if (mode === "bypass" || UNGATED_TOOLS.has(toolName)) return ALLOW;
	if (mode === "auto") return decideAuto(toolName, input, cwd);
	const plan = mode === "plan";
	const refuse = (what: string): Decision => ({ action: "block", reason: `Plan mode is read-only: ${what}. Present your plan with exit_plan before making changes.` });
	try {
		if (READ_TOOLS.has(toolName)) {
			const path = typeof input.path === "string" && input.path !== "" ? input.path : toolName === "read" ? undefined : ".";
			if (path === undefined) return { action: "ask", reason: "no path given" };
			const target = resolveTarget(path, cwd, toolName === "read");
			return target.inside ? ALLOW : { action: "ask", reason: `outside the workspace: ${target.real}`, key: `${toolName}:${target.real}` };
		}
		if (WRITE_TOOLS.has(toolName)) {
			if (plan) return refuse(`${toolName} is not allowed`);
			if (typeof input.path !== "string" || input.path === "") return { action: "ask", reason: "no path given" };
			const target = resolveTarget(input.path, cwd);
			if (target.protected) return { action: "ask", reason: `protected path: ${target.real}` };
			if (!target.inside) return { action: "ask", reason: `outside the workspace: ${target.real}`, key: `write:${target.real}` };
			return mode === "accept-edits" ? ALLOW : { action: "ask", reason: "changes a file", key: "edits-in-workspace" };
		}
		if (toolName === "bash") {
			const command = typeof input.command === "string" ? input.command : "";
			const judged = classifyBash(command, cwd);
			if (judged.readOnly && !judged.outside) return ALLOW;
			if (plan && !judged.readOnly) return refuse(`this command may change something (${judged.reason})`);
			return { action: "ask", reason: judged.reason, key: PROTECTED_TEXT.test(command) ? undefined : `bash:${cwd}\n${command}` };
		}
	} catch (error: any) {
		// a path that cannot be resolved: never let it through unasked
		return plan && !READ_TOOLS.has(toolName) ? refuse(error.message) : { action: "ask", reason: `cannot check: ${error.message}` };
	}
	if (plan) return refuse(`${toolName} is not allowed`);
	return { action: "ask", reason: "tool this extension does not know", key: `tool:${toolName}` };
}

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

const YES = "Yes";
const YES_SESSION = "Yes, for this session";
const NO = "No";
const NO_FEEDBACK = "No, with feedback";
const APPROVE_AUTO = "Approve, and run in auto mode";
const APPROVE_EDITS = "Approve, and accept edits without asking";
const APPROVE_ASK = "Approve, but ask before each edit";
const KEEP = "Keep planning";

const LABELS: Record<Mode, string> = {
	auto: "⏵⏵ auto mode",
	default: "ask permissions",
	"accept-edits": "⏵⏵ accept edits",
	plan: "⏸ plan mode",
	bypass: "⏵⏵ bypass permissions",
};

/** A mode the user chose by command or key; kept across /new, /resume and /reload in this process. */
const CHOSEN = Symbol.for("oppi.permission-mode");
/** What leaving plan mode goes back to; kept as long. */
const BEFORE_PLAN = Symbol.for("oppi.permission-mode-before-plan");
/** The session entry with the mode: {mode, before?}. */
const RECORD = "oppi-permission-mode";
const PLAN_MESSAGE = "permissions-plan";
const PLAN_ON = "Plan mode is on.";
/** from what asks least to what allows least */
const STRICTNESS: Mode[] = ["bypass", "auto", "accept-edits", "default", "plan"];
const stricter = (a: Mode, b: Mode): Mode => (STRICTNESS.indexOf(a) > STRICTNESS.indexOf(b) ? a : b);
const isMode = (value: unknown): value is Mode => (MODES as readonly unknown[]).includes(value);

/** Make text from the model safe to show in a prompt, keeping its start and end if it is long. */
export function printable(text: string, limit = 1500): string {
	const clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	if (clean.length <= limit) return clean;
	const half = Math.floor(limit / 2);
	return `${clean.slice(0, half)}\n[... ${clean.length - 2 * half} characters not shown ...]\n${clean.slice(-half)}`;
}

/** A key counts as part of typing for this long, and a dialog takes no answer this soon after it opens. */
const QUIET_MS = 700;
/** Someone who never stops typing gets the dialog after this long; it still ignores the typing. */
const PATIENCE_MS = 5000;

/** The text these bytes from the terminal would type, if any. */
function typed(data: string): string | undefined {
	const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data)?.[1];
	if (pasted !== undefined) return pasted;
	const key = decodeKittyPrintable(data);
	if (key !== undefined) return key;
	// several keys at once: over a slow connection a whole line can arrive together, with its Enter
	if (data.length > 1 && !data.includes("\x1b")) return data.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
	return /[\x00-\x1f\x7f]/.test(data) ? undefined : data;
}

/**
 * Keeps an answer from being typed by accident. Our dialogs appear whenever the agent gets there, and the
 * person may be halfway through a sentence: its Enter must not answer. While they type the dialog waits;
 * what they type into an open one goes to the editor afterwards.
 */
class Typing {
	private last = 0;
	private opened: number | undefined;
	private held = "";

	/** For ctx.ui.onTerminalInput. */
	key(data: string): { consume: boolean } | undefined {
		if (isKeyRelease(data)) return;
		const now = Date.now();
		const text = typed(data);
		const enter = matchesKey(data, "enter") || data === "\r" || data === "\n";
		const backspace = matchesKey(data, "backspace");
		if (this.opened === undefined) {
			// the mouse, and answers of the terminal itself, are not typing
			if (text !== undefined || enter || backspace) this.last = now;
			return;
		}
		// letters mean nothing to the dialog, so someone is typing
		if (text !== undefined) {
			this.held += text;
			this.last = now;
			return { consume: true };
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return;
		if (now >= Math.max(this.opened, this.last) + QUIET_MS) return;
		if (enter) this.held &&= `${this.held}\n`;
		if (backspace) this.held = this.held.slice(0, -1);
		if (enter || backspace) this.last = now;
		return { consume: true };
	}

	/** Until the person has stopped typing. */
	async pause(signal: AbortSignal): Promise<void> {
		const start = Date.now();
		while (!signal.aborted && Date.now() < Math.min(this.last + QUIET_MS, start + PATIENCE_MS)) await new Promise((done) => setTimeout(done, 50));
	}

	open() {
		this.opened = Date.now();
	}

	/** The dialog is gone and the editor is back: give it what was typed meanwhile. */
	close(ctx: ExtensionContext) {
		const text = this.held.trimEnd() && this.held.replace(/\n+$/, "");
		this.opened = undefined;
		this.held = "";
		if (!text) return;
		// pasting something like a path adds a space before it
		if (/^[/~.]/.test(text)) ctx.ui.setEditorText(ctx.ui.getEditorText() + text);
		else ctx.ui.pasteToEditor(text);
	}
}

interface Question {
	kind: "select" | "input";
	title: string;
	detail?: string;
	options?: string[];
	placeholder?: string;
	/** the terminal shows the detail already */
	shown?: boolean;
}
/** `by` tells an answer from someone pressing Esc (terminal, no value) and from the turn being stopped. */
interface Answer {
	value?: string;
	by: "terminal" | "remote" | "stopped";
}

export default function permissions(pi: ExtensionAPI) {
	let mode: Mode | undefined;
	let opted = false;
	let beforePlan: Mode = (globalThis as any)[BEFORE_PLAN] ?? "auto";
	let planToolRegistered = false;
	let planAnnounced = false;
	const allowed = new Set<string>();
	let queue: Promise<unknown> = Promise.resolve();
	const store = globalThis as any;
	const typing = new Typing();
	/** the session's context, for what does not come from an event of Pi */
	let session: ExtensionContext | undefined;
	/** the open /permissions menu: Pi shows one dialog at a time and forgets the one it replaces */
	let menu: AbortController | undefined;
	/** plans that were answered, to tell when another one of the same message was */
	let plansAnswered = 0;

	/** One dialog at a time: tool calls of one message are checked in parallel. */
	const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
		const result = queue.then(task);
		queue = result.catch(() => {});
		return result;
	};

	pi.registerFlag("permission-mode", { type: "string", description: `Permission mode: ${MODES.join(", ")} (default in the TUI: auto)` });

	function showMode(ctx: ExtensionContext) {
		if (opted && mode) ctx.ui.setStatus("permissions", LABELS[mode]);
	}

	function syncPlanTool() {
		if (mode === "plan") {
			if (!planToolRegistered) {
				pi.registerTool(exitPlanTool as any);
				planToolRegistered = true;
			}
			const active = pi.getActiveTools();
			if (!active.includes("exit_plan")) pi.setActiveTools([...active, "exit_plan"]);
		} else if (planToolRegistered) {
			const active = pi.getActiveTools();
			if (active.includes("exit_plan")) pi.setActiveTools(active.filter((name) => name !== "exit_plan"));
		}
	}

	function setMode(next: Mode, ctx: ExtensionContext, chosen = true) {
		if (next === "plan" && mode !== "plan") store[BEFORE_PLAN] = beforePlan = mode ?? "auto";
		const changed = mode !== next;
		mode = next;
		opted = true;
		if (chosen) store[CHOSEN] = next;
		syncPlanTool();
		showMode(ctx);
		record(ctx);
		if (changed) pi.events.emit("oppi:mode", { mode });
	}

	/** The mode this branch of the session was last in, if it says. */
	function recorded(ctx: ExtensionContext): { mode: Mode; before: Mode } | undefined {
		const entry: any = ctx.sessionManager.getBranch().findLast((e: any) => e.type === "custom" && e.customType === RECORD && isMode(e.data?.mode));
		return entry && { mode: entry.data.mode, before: isMode(entry.data.before) ? entry.data.before : "auto" };
	}

	/** Save the mode with the session, if it is news. A session that never left auto has no entry. */
	function record(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !opted || !mode) return;
		const last = recorded(ctx);
		if (mode === (last?.mode ?? "auto") && (mode !== "plan" || last?.before === beforePlan)) return;
		pi.appendEntry(RECORD, mode === "plan" ? { mode, before: beforePlan } : { mode });
	}

	/** Go back to the mode a continued session was left in, where that is stricter. Returns what to say about it. */
	function restore(ctx: ExtensionContext, explicit: boolean): string | undefined {
		const last = recorded(ctx);
		const base = mode as Mode;
		if (!last) return;
		if (stricter(base, last.mode) === base) return last.mode === "bypass" && base !== "bypass" ? `This session was in bypass mode, which is not restored. Permission mode: ${base}` : undefined;
		// a mode chosen in this process is newer than the flag
		if (explicit && !store[CHOSEN]) return `This session was in ${last.mode} mode. Now: ${base}, as ${pi.getFlag("permission-mode") === undefined ? "OPPI_PERMISSION_MODE" : "--permission-mode"} says`;
		if (last.mode === "plan") store[BEFORE_PLAN] = beforePlan = stricter(stricter(base, last.before), "auto");
		mode = last.mode;
		// from here on as if chosen now: /new must not drop it
		store[CHOSEN] = mode;
		return `Permission mode restored with this session: ${mode}`;
	}

	function initialMode(ctx: ExtensionContext): { mode: Mode; opted: boolean; invalid?: string; explicit?: boolean } {
		let requested: unknown = pi.getFlag("permission-mode");
		// the environment only counts where someone can answer
		if (requested === undefined && (ctx.mode === "tui" || ctx.mode === "rpc")) requested = process.env.OPPI_PERMISSION_MODE || undefined;
		const explicit = requested !== undefined;
		if (store[CHOSEN]) return { mode: store[CHOSEN], opted: true, explicit };
		if (requested === undefined) return ctx.mode === "tui" ? { mode: "auto", opted: true } : { mode: "bypass", opted: false };
		if ((MODES as readonly unknown[]).includes(requested)) return { mode: requested as Mode, opted: true, explicit };
		return { mode: "default", opted: true, explicit, invalid: String(requested) };
	}

	/** Ask here and, through pi.events, wherever else the person may be. The first answer counts. */
	async function ask(ctx: ExtensionContext, question: Question, signal: AbortSignal | undefined): Promise<Answer> {
		if (signal?.aborted) return { by: "stopped" };
		const id = randomUUID();
		const here = new AbortController();
		const stop = () => here.abort();
		signal?.addEventListener("abort", stop, { once: true });
		const gone = new Promise<undefined>((done) => here.signal.addEventListener("abort", () => done(undefined), { once: true }));
		const { kind, title, detail, options } = question;
		const terminal = ctx.mode === "tui";
		let answer: Answer | undefined;
		let guarded = false;
		const resolve = (value: unknown): boolean => {
			if (answer || here.signal.aborted || typeof value !== "string" || (kind === "select" && !options?.includes(value))) return false;
			answer = { value, by: "remote" };
			here.abort();
			return true;
		};
		pi.events.emit("oppi:dialog", { id, kind, title, detail, options, resolve });
		try {
			if (terminal && kind === "select") await typing.pause(here.signal);
			if (!here.signal.aborted) {
				menu?.abort();
				if (terminal) process.stdout.write("\x07");
				if (terminal && kind === "select") {
					typing.open();
					guarded = true;
				}
				const shown = kind === "select" ? ctx.ui.select(detail && !question.shown ? `${title}\n\n${detail}\n` : title, options ?? [], { signal: here.signal }) : ctx.ui.input(title, question.placeholder, { signal: here.signal });
				const value = await Promise.race([shown, gone]);
				if (!here.signal.aborted) answer = { value, by: "terminal" };
			}
			return answer ?? { by: "stopped" };
		} finally {
			answer ??= { by: "stopped" };
			signal?.removeEventListener("abort", stop);
			if (guarded) typing.close(ctx);
			pi.events.emit("oppi:dialog_end", { id });
		}
	}

	function ensureMode(ctx: ExtensionContext, continues = false): Mode {
		if (mode === undefined) {
			const initial = initialMode(ctx);
			mode = initial.mode;
			opted = initial.opted;
			if (initial.invalid !== undefined) {
				const warning = `Unknown permission mode "${initial.invalid}" (use ${MODES.join(", ")}); using default.`;
				if (ctx.hasUI) ctx.ui.notify(warning, "warning");
				else console.error(warning);
			}
			const said = continues && ctx.mode === "tui" ? restore(ctx, !!initial.explicit) : undefined;
			if (said) ctx.ui.notify(said, "info");
			syncPlanTool();
			showMode(ctx);
			if (opted) pi.events.emit("oppi:mode", { mode });
		}
		return mode;
	}

	const exitPlanTool = {
		name: "exit_plan",
		label: "exit_plan",
		description:
			"Plan mode is on: investigate with read-only tools, then call this with your complete plan (markdown) to ask the user for approval. Nothing can be changed until they approve.",
		exposure: "model-only",
		parameters: { type: "object", properties: { plan: { type: "string", description: "The plan, in markdown" } }, required: ["plan"] },
		renderCall(args: { plan?: unknown }, theme: any) {
			const plan = typeof args?.plan === "string" ? printable(args.plan, 20_000) : "";
			const box = new Container();
			box.addChild(new Text(theme.fg("toolTitle", theme.bold("Proposed plan")), 0, 0));
			box.addChild(new Markdown(plan, 0, 0, getMarkdownTheme()));
			return box;
		},
		async execute(_id: string, params: { plan: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
			const reply = (text: string, terminate = false) => ({ content: [{ type: "text" as const, text }], details: undefined, terminate });
			if (mode !== "plan") return reply("Plan mode is not on; carry on.");
			if (!ctx.hasUI) return reply("Nobody can approve a plan in this run, so plan mode stays on. Give the plan as your final answer.");
			const answered = plansAnswered;
			return exclusive(async () => {
				if (mode !== "plan") return reply("Plan mode is already off; carry on.");
				if (answered !== plansAnswered) return reply("The user already answered another plan. Present one plan at a time.", true);
				const question: Question = { kind: "select", title: "Ready to carry out this plan?", detail: printable(params.plan, 4000), options: [KEEP, APPROVE_AUTO, APPROVE_EDITS, APPROVE_ASK], shown: ctx.mode === "tui" };
				const { value: choice, by } = await ask(ctx, question, signal);
				plansAnswered++;
				if (choice === undefined && ctx.mode === "tui") {
					if (by === "terminal") ctx.abort();
					return reply("The user stopped the turn. Plan mode stays on.", true);
				}
				const approved: Mode | undefined = choice === APPROVE_AUTO ? "auto" : choice === APPROVE_EDITS ? "accept-edits" : choice === APPROVE_ASK ? "default" : undefined;
				if (approved) {
					setMode(approved, ctx);
					planAnnounced = false;
					return reply("The user approved the plan. Plan mode is off; carry it out now.");
				}
				const feedback = choice === KEEP ? (await ask(ctx, { kind: "input", title: "What should change in the plan?", placeholder: "Enter to skip" }, signal)).value : undefined;
				return feedback?.trim()
					? reply(`The user wants to keep planning: ${feedback.trim()}`)
					: reply("The user wants to keep planning. Wait for what they say next.", true);
			});
		},
	};

	/** Does the model still think that plan mode is on? */
	const announced = (ctx: ExtensionContext): boolean => {
		const last: any = opted && ctx.sessionManager.getBranch().findLast((e: any) => e.type === "custom_message" && e.customType === PLAN_MESSAGE);
		return !!last && String(last.content).startsWith(PLAN_ON);
	};

	pi.on("session_start", async (event: any, ctx: ExtensionContext) => {
		allowed.clear();
		mode = undefined;
		session = ctx;
		if (ctx.mode === "tui") ctx.ui.onTerminalInput?.((data) => typing.key(data));
		// /new, /fork and /reload go on in the mode on screen; --continue, --session and /resume bring another session
		ensureMode(ctx, event.reason === "startup" || event.reason === "resume");
		planAnnounced = announced(ctx);
		if (ctx.mode === "tui" || (ctx.mode === "rpc" && opted)) registerCommands();
	});

	pi.on("session_tree", async (_event: any, ctx: ExtensionContext) => {
		planAnnounced = announced(ctx);
	});

	pi.on("session_shutdown", async () => {
		session = undefined;
	});

	pi.events.on("oppi:set-mode", (request: any) => {
		const done = (ok: boolean, error?: string) => void (typeof request?.done === "function" && request.done(ok, error));
		const next = request?.mode;
		if (next === "bypass") return done(false, "Bypass mode can only be set with /permissions.");
		if (!(MODES as readonly unknown[]).includes(next)) return done(false, `Unknown mode. Use ${MODES.filter((m) => m !== "bypass").join(", ")}.`);
		if (!session || (ensureMode(session), !opted)) return done(false, "Permission modes are not on in this session.");
		setMode(next, session);
		done(true);
	});

	pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
		const current = ensureMode(ctx);
		// also a mode from the flag, or from before /new: this session does not know it yet
		record(ctx);
		if (event.messageType !== "user" || (current !== "plan" && !planAnnounced)) return;
		planAnnounced = current === "plan";
		const content = planAnnounced
			? `${PLAN_ON} Only read-only actions work. Investigate, then call exit_plan with your plan; do not try to change anything before it is approved.`
			: "Plan mode is off; you may make changes again.";
		return { message: { customType: PLAN_MESSAGE, content, display: false } };
	});

	pi.on("tool_call", async (event: any, ctx: ExtensionContext) => {
		const current = ensureMode(ctx);
		if (current === "bypass" || (planToolRegistered && event.toolName === "exit_plan")) return;
		const input = event.input ?? {};
		const first = decide(current, event.toolName, input, ctx.cwd);
		if (first.action === "allow") return;
		if (first.action === "block") return { block: true, reason: first.reason };
		if (!ctx.hasUI) return { block: true, reason: `Permission needed (${first.reason}) and there is no one to ask in this run.` };

		return exclusive(async () => {
			// the mode or the session's allowances may have changed while waiting for another dialog
			const decision = decide(mode as Mode, event.toolName, input, ctx.cwd);
			if (decision.action === "allow" || (decision.key && allowed.has(decision.key))) return;
			if (decision.action === "block") return { block: true, reason: decision.reason };
			if (ctx.signal?.aborted) return { block: true, reason: "Aborted." };
			const subject = event.toolName === "bash" ? String(input.command) : typeof input.path === "string" ? input.path : JSON.stringify(input);
			const reasons = (decision.reasons ?? [decision.reason]).map((reason) => printable(reason, 200));
			const more = reasons.length > 8 ? [`and ${reasons.length - 8} more`] : [];
			const why = reasons.length === 1 ? ` (${reasons[0]})` : `\n${[...reasons.slice(0, 8), ...more].map((reason) => `  • ${reason}`).join("\n")}`;
			// the answer that changes nothing comes first: it is the one Enter gives
			const question: Question = {
				kind: "select",
				title: `Allow ${printable(event.toolName, 80)}?${why}`,
				detail: printable(subject),
				options: decision.key ? [NO, YES, YES_SESSION, NO_FEEDBACK] : [NO, YES, NO_FEEDBACK],
			};
			const { value: choice, by } = await ask(ctx, question, ctx.signal);
			if (choice === YES || (choice === YES_SESSION && decision.key)) {
				// the mode may have changed while the question was open
				const now = decide(mode as Mode, event.toolName, input, ctx.cwd);
				if (now.action === "block") return { block: true, reason: now.reason };
				if (choice === YES_SESSION) allowed.add(decision.key as string);
				return;
			}
			if (by === "stopped") return { block: true, reason: "Aborted." };
			// Esc is not an answer about this call: stop, rather than let the model try something else
			if (choice === undefined && ctx.mode === "tui") {
				ctx.abort();
				return { block: true, reason: "The user stopped the turn." };
			}
			const feedback = choice === NO_FEEDBACK ? (await ask(ctx, { kind: "input", title: "What should it do instead?" }, ctx.signal)).value?.trim() : undefined;
			return { block: true, reason: feedback ? `The user declined this call and said: ${feedback}` : "The user declined this call. Do not retry it; ask or take another approach." };
		});
	});

	/** Not in print and json runs, or an RPC run without modes: there "/plan the migration" is a task for the model. */
	function registerCommands() {
		pi.registerCommand("permissions", {
			description: `Show or set the permission mode (${MODES.join(", ")})`,
			getArgumentCompletions: (prefix: string) => MODES.filter((m) => m.startsWith(prefix)).map((m) => ({ value: m, label: m })),
			handler: async (args: string, ctx: ExtensionContext) => {
				const current = ensureMode(ctx);
				let requested = args.trim();
				if (!requested && ctx.hasUI) {
					const opened = new AbortController();
					menu = opened;
					requested = (await ctx.ui.select(`Permission mode (now: ${current})`, [...MODES], { signal: opened.signal })) ?? "";
					if (menu === opened) menu = undefined;
				}
				if (!requested) return;
				if (!(MODES as readonly string[]).includes(requested)) return ctx.ui.notify(`Unknown mode "${requested}". Use ${MODES.join(", ")}.`, "warning");
				setMode(requested as Mode, ctx);
				ctx.ui.notify(`Permission mode: ${requested}`, "info");
			},
		});

		pi.registerCommand("plan", {
			description: "Toggle plan mode (read-only until you approve a plan)",
			handler: async (_args: string, ctx: ExtensionContext) => {
				const next = ensureMode(ctx) === "plan" ? beforePlan : "plan";
				setMode(next, ctx);
				ctx.ui.notify(next === "plan" ? "Plan mode on: read-only." : `Plan mode off: ${next}.`, "info");
			},
		});
	}

	pi.registerShortcut("ctrl+alt+p", {
		description: "Cycle permission modes (bypass only with /permissions)",
		handler: async (ctx: ExtensionContext) => {
			const cycle = MODES.filter((m) => m !== "bypass");
			setMode(cycle[(cycle.indexOf(ensureMode(ctx) as (typeof cycle)[number]) + 1) % cycle.length], ctx);
		},
	});
}
