// Runs install.sh against a stand-in clone and a stand-in Pi, in a temporary HOME. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
	statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const installer = join(repoRoot, "install.sh");
const skip = process.platform !== "linux" && "the installer is Linux only";
const sh = process.env.OPPI_TEST_SH || (existsSync("/usr/bin/dash") || existsSync("/bin/dash") ? "dash" : "sh"); // OPPI_TEST_SH, OPPI_TEST_ZSH: other shells to test with
const nodeDir = dirname(process.execPath);

const tmp = mkdtempSync(join(tmpdir(), "oppi-install-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const fakes = join(tmp, "fakes");
const clone = join(tmp, "clone");

function file(path, text, mode = 0o644) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, mode);
}

if (!skip) {
	// So the installer downloads neither rg nor fd.
	for (const name of ["rg", "fd"]) file(join(fakes, name), "#!/bin/sh\n", 0o755);
	const pkg = join(tmp, "stub/package");
	file(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.2.0" }));
	file(join(pkg, "dist/bundle/cli.js"), 'console.log("stub-pi " + process.argv.slice(2).join(" "));\nif (process.argv.includes("showenv")) console.log("skip=" + process.env.PI_SKIP_VERSION_CHECK + " pinned=" + process.env.OPPI_PINNED);\nif (process.argv[2] === "wait") setTimeout(() => {}, 60_000);\n');
	execFileSync("tar", ["-czf", join(tmp, "pi.tgz"), "-C", join(tmp, "stub"), "package"]);
	file(join(clone, "bin/oppi"), '#!/usr/bin/env bash\nexec "$OPPI_PI" "$@"\n', 0o755);
	file(join(clone, "extension/oppi.ts"), "");
	file(
		join(clone, "lock/package.json"),
		JSON.stringify({ private: true, dependencies: { "@earendil-works/pi-coding-agent": `file:${join(tmp, "pi.tgz")}` } }),
	);
	execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
		cwd: join(clone, "lock"),
		env: { PATH: `${nodeDir}:${process.env.PATH}`, HOME: tmp },
	});
	copyFileSync(installer, join(clone, "install.sh"));
}

function home(name = "home") {
	const dir = mkdtempSync(join(tmp, `${name} `)); // a space, on purpose
	const root = join(dir, ".local/share/oppi");
	return { dir, root, bin: join(dir, ".local/bin/oppi") };
}

function env(h, extra = {}) {
	return { HOME: h.dir, SHELL: "/bin/bash", PATH: `${fakes}:${nodeDir}:/usr/bin:/bin`, ...extra };
}

const run = (h, args = [], extra = {}, script = join(clone, "install.sh")) =>
	spawnSync(sh, [script, ...args], { encoding: "utf8", env: env(h, extra), cwd: h.dir });
const oppi = (h, args) => spawnSync(h.bin, args, { encoding: "utf8", env: env(h) });
const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);

test("installs from a clone, and the oppi command runs", { skip }, () => {
	const h = home();
	const r = run(h);
	ok(r);
	assert.equal(readlinkSync(h.bin), join(h.root, "oppi"));
	assert.equal(oppi(h, ["hello", "a b"]).stdout, "stub-pi hello a b\n");
	assert.match(readFileSync(join(h.dir, ".profile"), "utf8"), /added by oppi installer/);
	assert.ok(!existsSync(join(h.dir, ".pi")), "the installer must not create ~/.pi");
	assert.match(r.stdout, /using your Node/);
});

test("reinstalling is idempotent and keeps at most two versions", { skip }, () => {
	const h = home();
	for (let i = 0; i < 5; i++) {
		const r = run(h);
		ok(r);
		assert.doesNotMatch(r.stdout, /already running/); // nothing is
	}
	assert.equal(readdirSync(join(h.root, "versions")).length, 2);
	assert.equal(readFileSync(join(h.dir, ".profile"), "utf8").match(/added by oppi/g).length, 1);
	assert.equal(oppi(h, ["x"]).stdout, "stub-pi x\n");
});

test("uninstall restores shell files and keeps ~/.pi", { skip }, () => {
	const h = home();
	const bashrc = "alias ll='ls -l'\n";
	file(join(h.dir, ".bashrc"), bashrc);
	file(join(h.dir, ".pi/agent/auth.json"), "{}");
	ok(run(h));
	// The installed copy of the script is enough, as after `curl | sh`.
	ok(run(h, ["--uninstall"], {}, join(h.root, "install.sh")));
	assert.ok(!existsSync(h.root) && !existsSync(h.bin));
	assert.equal(readFileSync(join(h.dir, ".bashrc"), "utf8"), bashrc);
	assert.equal(readFileSync(join(h.dir, ".pi/agent/auth.json"), "utf8"), "{}");
});

test("the installed script finds a custom install again", { skip }, () => {
	const h = home();
	const custom = { OPPI_HOME: join(h.dir, "opt/oppi"), OPPI_BIN_DIR: join(h.dir, "tools") };
	ok(run(h, [], custom));
	ok(run(h, ["--uninstall"], {}, join(custom.OPPI_HOME, "install.sh")));
	assert.ok(!existsSync(custom.OPPI_HOME) && !existsSync(join(custom.OPPI_BIN_DIR, "oppi")));
});

test("piped into a shell, it clones the repository", { skip }, () => {
	const repo = join(tmp, "repo");
	execFileSync("cp", ["-R", clone, repo]);
	const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "x");
	const h = home();
	const r = spawnSync(sh, [], {
		encoding: "utf8",
		input: readFileSync(installer, "utf8"),
		env: env(h, { OPPI_REPO: `file://${repo}` }),
		cwd: h.dir,
	});
	ok(r);
	assert.match(r.stdout, /cloning/);
	assert.equal(oppi(h, ["y"]).stdout, "stub-pi y\n");
});

test("leaves other people's files alone", { skip }, () => {
	const h = home();
	file(h.bin, "#!/bin/sh\necho mine\n", 0o755);
	assert.match(run(h).stderr, /was not created by this installer/);
	ok(run(h, ["--uninstall"]));
	assert.equal(oppi(h, []).stdout, "mine\n");
	file(join(h.dir, "full/keep"), "");
	const r = run(h, [], { OPPI_HOME: join(h.dir, "full") });
	assert.match(r.stderr, /not an oppi install/);
	assert.notEqual(run(h, ["--uninstall"], { OPPI_HOME: join(h.dir, "full") }).status, 0);
	assert.ok(existsSync(join(h.dir, "full/keep")));
});

test("a bad Node download is rejected and the old install survives", { skip }, () => {
	const h = home();
	ok(run(h));
	const current = readlinkSync(join(h.root, "current"));
	const version = readFileSync(installer, "utf8").match(/^NODE_VERSION=(.*)$/m)[1];
	const mirror = join(h.dir, "mirror");
	for (const arch of ["x64", "arm64", "x64-musl", "arm64-musl"])
		file(join(mirror, `v${version}/node-v${version}-linux-${arch}.tar.gz`), "not node");
	const r = run(h, [], { OPPI_PRIVATE_NODE: "1", OPPI_NODE_MIRROR: `file://${mirror}`, OPPI_MUSL_MIRROR: `file://${mirror}` });
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /checksum mismatch/);
	assert.equal(readlinkSync(join(h.root, "current")), current);
	assert.deepEqual(readdirSync(join(h.root, "versions")).length, 1);
	assert.ok(!existsSync(join(h.root, ".lock")));
	assert.equal(oppi(h, ["z"]).stdout, "stub-pi z\n");
});

test("a launcher that runs the lockfile's pi still gets the chosen Node", { skip }, () => {
	const other = join(tmp, "other");
	execFileSync("cp", ["-R", clone, other]);
	file(join(other, "bin/oppi"), '#!/usr/bin/env bash\nexec "$(dirname "$(readlink -f "$0")")/../lock/node_modules/.bin/pi" "$@"\n', 0o755);
	const h = home();
	ok(run(h, [], {}, join(other, "install.sh")));
	// An old node earlier on PATH must not be used.
	file(join(h.dir, "old/node"), "#!/bin/sh\nexit 9\n", 0o755);
	const r = spawnSync(h.bin, ["q"], { encoding: "utf8", env: env(h, { PATH: `${join(h.dir, "old")}:/usr/bin:/bin` }) });
	assert.equal(r.stdout, "stub-pi q\n", r.stderr);
});

// --- a private Node, faked by scripts that run this test's own Node and npm ---

/** A clone whose installer accepts a stand-in Node archive, and the environment that selects it. */
function withPrivateNode(source, name) {
	const dir = join(tmp, name);
	cpSync(source, dir, { recursive: true });
	const pack = join(tmp, `${name}-node`);
	file(join(pack, "node-x/bin/node"), `#!/bin/sh\nPRIVATE_NODE=1 exec '${process.execPath}' "$@"\n`, 0o755);
	file(join(pack, "node-x/bin/npm"), `#!/bin/sh\nexec '${join(nodeDir, "npm")}' "$@"\n`, 0o755);
	const tgz = join(pack, "node.tgz");
	execFileSync("tar", ["-czf", tgz, "--owner=12345", "--group=12345", "-C", pack, "node-x"]);
	const sum = execFileSync("sha256sum", [tgz], { encoding: "utf8" }).split(" ")[0];
	const text = readFileSync(installer, "utf8");
	const version = text.match(/^NODE_VERSION=(.*)$/m)[1];
	writeFileSync(join(dir, "install.sh"), text.replace(/^(NODE_SHA_\w+)=.*$/gm, `$1=${sum}`));
	for (const arch of ["x64", "arm64", "x64-musl", "arm64-musl"]) {
		const to = join(pack, `v${version}/node-v${version}-linux-${arch}.tar.gz`);
		mkdirSync(dirname(to), { recursive: true });
		copyFileSync(tgz, to);
	}
	const mirror = `file://${pack}`;
	return { script: join(dir, "install.sh"), env: { OPPI_PRIVATE_NODE: "1", OPPI_NODE_MIRROR: mirror, OPPI_MUSL_MIRROR: mirror } };
}

const versions = (h) => readdirSync(join(h.root, "versions"));
const marked = (path) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l.includes("added by oppi installer")).length : 0);

test("a symlinked HOME can be updated and uninstalled from the installed copy", { skip }, () => {
	const real = home("real");
	const link = join(tmp, "linked home");
	symlinkSync(real.dir, link);
	const h = { dir: link, root: join(link, ".local/share/oppi"), bin: join(link, ".local/bin/oppi") };
	ok(run(h));
	const copy = join(h.root, "install.sh");
	const repo = join(tmp, "repo-linked");
	cpSync(clone, repo, { recursive: true });
	const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "x");
	ok(run(h, [], { OPPI_REPO: `file://${repo}` }, copy));
	assert.equal(versions(h).length, 2);
	assert.equal(oppi(h, ["x"]).stdout, "stub-pi x\n");
	ok(run(h, ["--uninstall"], {}, copy));
	assert.throws(() => lstatSync(h.bin), "no dangling link");
	assert.ok(!existsSync(h.root));
	assert.equal(marked(join(h.dir, ".profile")), 0);
});

test("a startup file that cannot be written is skipped with a note", { skip }, () => {
	const h = home();
	mkdirSync(join(h.dir, ".profile")); // unwritable for root too
	file(join(h.dir, ".bashrc"), "x=1");
	const r = run(h);
	ok(r);
	assert.match(r.stdout, /cannot write .*\.profile; skipped/);
	assert.match(r.stdout, /next: open a new terminal/);
	assert.equal(marked(join(h.dir, ".bashrc")), 1);
	assert.match(readFileSync(join(h.dir, ".bashrc"), "utf8"), /^x=1\ncase /);
	ok(run(h, ["--uninstall"]));
	assert.equal(readFileSync(join(h.dir, ".bashrc"), "utf8"), "x=1\n");
});

test("leftovers of a killed install are removed, and nothing else", { skip }, () => {
	const h = home();
	ok(run(h));
	file(join(h.root, "versions/.stage.AbC123/dl/x"), "");
	file(join(h.root, "versions/mine/keep"), "");
	file(join(h.root, "notes.txt"), "");
	file(join(h.root, ".lock/pid"), "999999999\n");
	ok(run(h));
	assert.deepEqual(versions(h).filter((v) => !/^\d{14}-\d+$/.test(v)), ["mine"]);
	const r = run(h, ["--uninstall"]);
	ok(r);
	assert.match(r.stdout, /not from this installer; kept/);
	assert.deepEqual(readdirSync(h.root).sort(), ["notes.txt", "versions"]);
	assert.deepEqual(versions(h), ["mine"]);
});

test("a live install blocks both another install and an uninstall", { skip }, () => {
	const h = home();
	ok(run(h));
	file(join(h.root, ".lock/pid"), `${process.pid}\n`);
	for (const args of [[], ["--uninstall"]]) assert.match(run(h, args).stderr, /another install is running/);
	assert.equal(oppi(h, ["x"]).stdout, "stub-pi x\n");
});

test("only one process gets a stale lock", { skip }, async () => {
	const lib = join(tmp, "lib.sh");
	writeFileSync(lib, readFileSync(installer, "utf8").replace(/^main "\$@".*$/m, ""));
	for (let round = 0; round < 15; round++) {
		const root = join(tmp, `race${round}`);
		file(join(root, ".lock/pid"), "999999999\n");
		const winners = await Promise.all(Array.from({ length: 6 }, () => new Promise((done) => {
			// The winner outlives the others' attempts.
			spawn(sh, ["-c", '. "$1"; ROOT=$2; lock; sleep 1', "sh", lib, root], { stdio: "ignore" }).on("exit", (code) => done(code === 0 ? 1 : 0));
		})));
		assert.equal(winners.reduce((a, b) => a + b), 1);
	}
});

const zsh = [process.env.OPPI_TEST_ZSH, "/usr/bin/zsh", "/bin/zsh"].find((p) => p && existsSync(p));
test("zsh install.sh uses the clone", { skip: skip || (!zsh && "zsh is not installed") }, () => {
	const h = home();
	const r = spawnSync(zsh, ["-f", "install.sh"], { encoding: "utf8", env: env(h, { SHELL: "/bin/zsh", OPPI_REPO: "file:///nowhere" }), cwd: clone });
	ok(r);
	assert.doesNotMatch(r.stdout, /cloning/);
	assert.equal(oppi(h, ["x"]).stdout, "stub-pi x\n");
	assert.equal(marked(join(h.dir, ".zshrc")), 1);
	ok(spawnSync(zsh, ["-f", join(clone, "install.sh"), "--uninstall"], { encoding: "utf8", env: env(h) }));
	assert.ok(!existsSync(h.root));
});

test("fish: XDG_CONFIG_HOME is used and a user's own oppi.fish is kept", { skip }, () => {
	const h = home();
	const conf = join(h.dir, "cfg/fish/conf.d");
	const fish = { SHELL: "/usr/bin/fish", XDG_CONFIG_HOME: join(h.dir, "cfg") };
	file(join(conf, "oppi.fish"), "alias o oppi\n");
	ok(run(h, [], fish));
	ok(run(h, [], fish));
	assert.equal(readFileSync(join(conf, "oppi.fish"), "utf8"), "alias o oppi\n");
	assert.match(readFileSync(join(conf, "oppi-path.fish"), "utf8"), /set -gx PATH/);
	assert.ok(!existsSync(join(h.dir, ".config")));
	ok(run(h, ["--uninstall"], fish));
	assert.deepEqual(readdirSync(conf), ["oppi.fish"]);
});

test("bash with only .bash_login gets its PATH there", { skip }, () => {
	const h = home();
	file(join(h.dir, ".bash_login"), "");
	ok(run(h));
	assert.ok(!existsSync(join(h.dir, ".profile")));
	const r = spawnSync("bash", ["-lc", "command -v oppi"], { encoding: "utf8", env: env(h) });
	assert.equal(r.stdout.trim(), h.bin);
});

test("another OPPI_BIN_DIR moves the command and the PATH line", { skip }, () => {
	const h = home();
	ok(run(h));
	const other = "export FOO=1 # added by oppi installer\n"; // not a line this installer writes
	const profile = join(h.dir, ".profile");
	writeFileSync(profile, other + readFileSync(profile, "utf8"));
	const dir = join(h.dir, "tools");
	ok(run(h, [], { OPPI_BIN_DIR: dir }));
	assert.throws(() => lstatSync(h.bin));
	assert.ok(existsSync(join(dir, "oppi")));
	const text = readFileSync(profile, "utf8");
	assert.ok(!text.includes(".local/bin") && text.includes(`${dir}:`) && text.startsWith(other));
	// The same directory by another name keeps its link.
	symlinkSync(dir, join(h.dir, "alias"));
	ok(run(h, [], { OPPI_BIN_DIR: join(h.dir, "alias") }));
	assert.ok(existsSync(join(dir, "oppi")));
	ok(run(h, ["--uninstall"]));
	assert.throws(() => lstatSync(join(dir, "oppi")));
	assert.equal(readFileSync(profile, "utf8"), other);
});

test("npm settings that would break the install are overridden", { skip }, () => {
	for (const line of ["global=true", "location=global", "dry-run=true", "package-lock=false", "package-lock-only=true", "install-strategy=linked"]) {
		const h = home();
		file(join(h.dir, ".npmrc"), `${line}\nprefix=${join(h.dir, "npm-global")}\n`);
		const r = run(h);
		assert.equal(r.status, 0, line + r.stdout + r.stderr);
		assert.equal(oppi(h, ["x"]).stdout, "stub-pi x\n", line);
		assert.ok(!existsSync(join(h.dir, "npm-global")), line);
	}
});

// The repository's own files, with the stand-in Pi.
function fullClone() {
	const dir = join(tmp, "full");
	if (existsSync(dir)) return dir;
	cpSync(clone, dir, { recursive: true });
	for (const f of ["bin", "extension", "remote", "prompts", "assets", "package.json"]) cpSync(join(repoRoot, f), join(dir, f), { recursive: true });
	return dir;
}

test("everything the launcher and the phone server need is installed", { skip }, () => {
	const h = home();
	ok(run(h, [], {}, join(fullClone(), "install.sh")));
	for (const f of ["bin", "extension", "remote", "prompts", "assets"]) {
		const list = (root) => readdirSync(join(root, f), { recursive: true }).sort();
		assert.deepEqual(list(join(h.root, "current/app")), list(repoRoot), f);
	}
	assert.match(oppi(h, ["x"]).stdout, /^stub-pi --extension .*oppi\.ts/);
});

test("oppi remote runs with the private Node when the system's is missing or too old", { skip }, () => {
	const h = home();
	const p = withPrivateNode(fullClone(), "private");
	// Really chosen because of the old one, not because of OPPI_PRIVATE_NODE.
	const old = join(h.dir, "old");
	file(join(old, "node"), "#!/bin/sh\necho old >&2\nexit 9\n", 0o755);
	const extra = { ...p.env, OPPI_PRIVATE_NODE: "", PATH: `${old}:${fakes}:/usr/bin:/bin` };
	const r = run(h, [], extra, p.script);
	ok(r);
	assert.match(r.stdout, /downloading Node/);
	const bare = join(h.dir, "bare"); // no node at all
	mkdirSync(bare);
	for (const c of ["bash", "sh", "dirname", "readlink"]) symlinkSync(execFileSync("sh", ["-c", `command -v ${c}`], { encoding: "utf8" }).trim(), join(bare, c));
	for (const PATH of [`${old}:/usr/bin:/bin`, bare]) {
		for (const extraEnv of [{}, { OPPI_NODE: join(realpathSync(h.root), "versions/20200101000000-1/run-node") }]) {
			const r = spawnSync(h.bin, ["remote", "--help"], { encoding: "utf8", env: env(h, { PATH, ...extraEnv }) });
			assert.equal(r.status, 0, r.stderr);
			assert.match(r.stdout, /oppi remote pair/);
			assert.equal(r.stderr, "");
		}
	}
	if (process.getuid() === 0) assert.equal(statSync(join(h.root, "current/node/bin/node")).uid, 0, "archive owners are not kept");
	// An update started from inside oppi must not take the old version's private Node for the system's.
	const inside = `${extra.PATH}:${join(realpathSync(join(h.root, "current")), "node/bin")}`;
	assert.match(run(h, [], { ...extra, PATH: inside }, p.script).stdout, /downloading Node/);
});

test("updates keep a version that is still running", { skip }, async () => {
	const h = home();
	ok(run(h));
	const first = versions(h)[0];
	const child = spawn(h.bin, ["wait"], { env: env(h), stdio: ["ignore", "pipe", "inherit"] });
	const gone = new Promise((done) => child.on("exit", done));
	try {
		await new Promise((done) => child.stdout.once("data", done));
		for (let i = 0; i < 3; i++) {
			const r = run(h);
			ok(r);
			assert.match(r.stdout, /already running keep their version/);
		}
		assert.ok(versions(h).includes(first));
		assert.equal(versions(h).length, 3);
	} finally {
		child.kill();
		await gone;
	}
	ok(run(h));
	assert.ok(!versions(h).includes(first));
	assert.equal(versions(h).length, 2);
});

const script = ["/usr/bin/script", "/bin/script"].find((p) => existsSync(p));
test("the version check is skipped only for interactive runs of the pinned Pi", { skip: skip || (!script && "script is not installed") }, () => {
	const h = home();
	ok(run(h, [], {}, join(fullClone(), "install.sh")));
	const onTty = (args, extra) =>
		spawnSync(script, ["-qec", `'${h.bin}' ${args}`, "/dev/null"], { encoding: "utf8", env: env(h, extra), input: "" }).stdout;
	assert.match(onTty("showenv"), /skip=1 pinned=undefined/);
	assert.match(onTty("--print showenv"), /skip=undefined pinned=undefined/);
	assert.match(oppi(h, ["showenv"]).stdout, /skip=undefined pinned=undefined/);
	// The user's own Pi is not pinned, even inside a session that has the variable.
	const own = join(h.dir, "own-pi");
	file(own, '#!/bin/sh\necho "own skip=${PI_SKIP_VERSION_CHECK:-no}"\n', 0o755);
	assert.match(onTty("showenv", { OPPI_PI: own, OPPI_PINNED: "1" }), /own skip=no/);
});
