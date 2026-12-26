#!/bin/sh
# oppi installer for Linux (and WSL). User-level, no sudo. POSIX sh, so it runs under dash and busybox.
#
#   sh install.sh               install or upgrade from this clone
#   curl -fsSL https://raw.githubusercontent.com/huggingface/oppi/main/install.sh | sh
#                               the same, cloning the repository with git
#   sh install.sh --uninstall   remove oppi (keeps ~/.pi: settings, logins, sessions)
#
# Environment:
#   OPPI_HOME              install directory (default ~/.local/share/oppi)
#   OPPI_BIN_DIR           where the `oppi` command goes (default ~/.local/bin)
#   OPPI_REPO, OPPI_REF    repository and branch or tag to clone when not run from a clone
#   OPPI_PRIVATE_NODE=1    use a private Node even if the system one is new enough
#   OPPI_NO_MODIFY_PATH=1  do not edit shell startup files
#   OPPI_NODE_MIRROR       mirror of https://nodejs.org/dist
#   OPPI_MUSL_MIRROR       mirror of https://unofficial-builds.nodejs.org/download/release (arm64 musl)
# The checksum variables are read through eval, and several strings are literal shell code.
# shellcheck disable=SC2034,SC2154,SC2016,SC2086
if [ -n "${ZSH_VERSION:-}" ]; then emulate sh; fi # `zsh install.sh`: split words, allow unmatched globs
set -eu
SELF=$0 # inside a function, zsh's $0 is the function's name
unset CDPATH

# Checksums are from each release's SHASUMS256.txt. Change them together with the version.
NODE_VERSION=24.24.0
NODE_SHA_x64=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
NODE_SHA_arm64=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8
NODE_SHA_x64_musl=d1925d6e631a2182b4982b0fd694e4e8a5aedee3dae26c82d5f47b13acc616b6
NODE_SHA_arm64_musl=95cdad33dd2b3747250d46ff0e043c08be465099690a7d5ce82d077662931049
# ripgrep publishes .sha256 files; fd does not, so its sums were computed from the GitHub release assets.
RG_VERSION=15.1.0
RG_SHA_x64=1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599
RG_SHA_arm64=2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e
FD_VERSION=10.3.0
FD_SHA_x64=2b6bfaae8c48f12050813c2ffe1884c61ea26e750d803df9c9114550a314cd14
FD_SHA_arm64=996b9b1366433b211cb3bbedba91c9dbce2431842144d925428ead0adf32020b

MARK='# added by oppi installer'

say() { printf '%s\n' "oppi: $*"; }
die() { printf '%s\n' "oppi: error: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
phys() { (cd -P "$1" 2>/dev/null && pwd) || printf '%s\n' "$1"; } # dir, with symlinks resolved if it exists

pkg_hint() {
	if have apt-get; then echo "sudo apt-get install $*"
	elif have dnf; then echo "sudo dnf install $*"
	elif have pacman; then echo "sudo pacman -S $*"
	elif have zypper; then echo "sudo zypper install $*"
	elif have apk; then echo "apk add $* (as root)"
	else echo "install with your package manager: $*"; fi
}

fetch() { # url dest
	case "$1" in
	file://*) cp "${1#file://}" "$2" ;;
	https://*)
		if have curl; then curl -fL --proto '=https' --tlsv1.2 --retry 3 -sS -o "$2" "$1"
		elif have wget; then wget -q -O "$2" "$1"
		else die "missing: curl. Run: $(pkg_hint curl)   then re-run this installer."; fi ;;
	*) die "refusing non-https URL: $1" ;;
	esac
}

get() { # url sha256 dest
	fetch "$1" "$3" || die "download failed: $1"
	actual=$(sha256sum "$3" | cut -d' ' -f1)
	[ "$actual" = "$2" ] || { rm -f "$3"; die "checksum mismatch for $1 (expected $2, got $actual)"; }
}

node_ok() { # node-binary
	"$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' >/dev/null 2>&1
}

# Sets NODE and NPM from the system if both are usable.
system_node() {
	[ "${OPPI_PRIVATE_NODE:-}" != 1 ] && have node && node_ok node || return 1
	# The real binary, so that a version manager shim or `nvm use` cannot swap it out later.
	NODE=$(node -e 'process.stdout.write(process.execPath)') || return 1
	NPM=${NODE%/*}/npm
	[ -x "$NPM" ] || NPM=$(command -v npm) || return 1
	case "$NODE:$NPM" in /mnt/[a-z]/* | *:/mnt/[a-z]/* | *\'*) return 1 ;; esac # Windows tools seen from WSL
	"$NPM" --version >/dev/null 2>&1
}

detect_platform() {
	[ "$(uname -s)" = Linux ] || die "this installer supports Linux and WSL only"
	case "$(uname -m)" in
	x86_64 | amd64) arch=x64 cpu=x86_64 ;;
	aarch64 | arm64) arch=arm64 cpu=aarch64 ;;
	*) die "unsupported CPU: $(uname -m) (x86_64 and arm64 only)" ;;
	esac
	musl=""
	if ls /lib/ld-musl-* >/dev/null 2>&1 && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then musl=_musl; fi
}

download_node() {
	if [ -z "$musl" ]; then
		glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}') || glibc=""
		case "$glibc" in 1.* | 2.[0-9] | 2.1[0-9] | 2.2[0-7])
			die "glibc $glibc is too old for Node $NODE_VERSION; 2.28+ needed (Ubuntu 20.04, Debian 10, RHEL 8)" ;;
		esac
	elif ! ls /usr/lib/libstdc++.so.6* >/dev/null 2>&1; then
		die "missing: libstdc++. Run: $(pkg_hint libstdc++)   then re-run this installer."
	fi
	say "downloading Node $NODE_VERSION (private copy; your system is left alone)"
	eval "sha=\$NODE_SHA_$arch$musl"
	base=${OPPI_NODE_MIRROR:-https://nodejs.org/dist}
	file=node-v$NODE_VERSION-linux-$arch.tar.gz
	if [ -n "$musl" ]; then
		file=node-v$NODE_VERSION-linux-$arch-musl.tar.gz
		# nodejs.org ships musl builds for x64 only.
		[ "$arch" = x64 ] || base=${OPPI_MUSL_MIRROR:-https://unofficial-builds.nodejs.org/download/release}
	fi
	get "$base/v$NODE_VERSION/$file" "$sha" "$stage/dl/node.tgz"
	mkdir "$stage/node"
	# -o: root would otherwise keep the owners recorded in the archive.
	tar -oxzf "$stage/dl/node.tgz" -C "$stage/node" --strip-components=1
	"$stage/node/bin/node" -e 0 || die "the downloaded Node does not run on this system"
}

# rg and fd: without them Pi downloads the latest release from GitHub on first run, unverified.
download_tools() {
	mkdir "$stage/tools"
	if ! have rg; then
		eval "sha=\$RG_SHA_$arch"
		libc=musl
		[ "$arch" = x64 ] || libc=gnu
		if [ -n "$musl" ] && [ "$libc" = gnu ]; then
			say "note: no static ripgrep for arm64: $(pkg_hint ripgrep)"
		else
			name=ripgrep-$RG_VERSION-$cpu-unknown-linux-$libc
			get "https://github.com/BurntSushi/ripgrep/releases/download/$RG_VERSION/$name.tar.gz" "$sha" "$stage/dl/rg.tgz"
			tar -oxzf "$stage/dl/rg.tgz" -C "$stage/dl"
			mv "$stage/dl/$name/rg" "$stage/tools/"
		fi
	fi
	if ! have fd && ! have fdfind; then
		eval "sha=\$FD_SHA_$arch"
		name=fd-v$FD_VERSION-$cpu-unknown-linux-musl
		get "https://github.com/sharkdp/fd/releases/download/v$FD_VERSION/$name.tar.gz" "$sha" "$stage/dl/fd.tgz"
		tar -oxzf "$stage/dl/fd.tgz" -C "$stage/dl"
		mv "$stage/dl/$name/fd" "$stage/tools/"
	fi
}

# Copies the files oppi needs from the clone this script is in, or from a fresh clone.
get_source() {
	src=""
	if [ -n "$self_dir" ] && [ -f "$self_dir/bin/oppi" ] && [ -f "$self_dir/lock/package-lock.json" ]; then src=$self_dir; fi
	if [ -z "$src" ]; then
		have git || die "missing: git. Run: $(pkg_hint git)   then re-run this installer."
		repo=${OPPI_REPO:-https://github.com/huggingface/oppi}
		say "cloning $repo"
		GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 ${OPPI_REF:+--branch "$OPPI_REF"} "$repo" "$stage/dl/src" ||
			die "git clone failed: $repo"
		src=$stage/dl/src
	fi
	for f in bin/oppi extension lock/package.json lock/package-lock.json; do
		[ -e "$src/$f" ] || die "$src does not look like oppi (no $f)"
	done
	mkdir -p "$stage/app/lock"
	cp "$src/lock/package.json" "$src/lock/package-lock.json" "$stage/app/lock/"
	for f in bin extension remote prompts assets package.json README.md LICENSE install.sh; do
		if [ -e "$src/$f" ]; then cp -R "$src/$f" "$stage/app/"; fi
	done
}

# Startup files that exist, and ~/.profile if a login bash would read it.
rc_files() {
	if [ -e "$HOME/.profile" ] || { [ ! -f "$HOME/.bash_profile" ] && [ ! -f "$HOME/.bash_login" ]; }; then echo "$HOME/.profile"; fi
	for f in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "${ZDOTDIR:-$HOME}/.zshrc"; do
		if [ -f "$f" ]; then echo "$f"; fi
	done
}

path_line() { # bin-dir
	printf '%s\n' "case \":\$PATH:\" in *\":$1:\"*) ;; *) export PATH=\"$1:\$PATH\" ;; esac $MARK"
}

fish_text() { # bin-dir
	printf '%s\ncontains -- %s $PATH; or set -gx PATH %s $PATH\n' "$MARK" "'$1'" "'$1'"
}

fish_files() { # the second name is for people who have an oppi.fish of their own
	for f in oppi.fish oppi-path.fish; do echo "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/$f"; done
}

fish_ours() { # file bin-dir: is it exactly what this installer writes?
	[ -f "$1" ] && [ "$(cat "$1" 2>/dev/null)" = "$(fish_text "$2")" ]
}

add_to_fish() {
	fish_files | {
		while IFS= read -r f; do
			if fish_ours "$f" "$BIN"; then return; fi
			if [ -e "$f" ] || [ -L "$f" ]; then continue; fi
			if { mkdir -p "${f%/*}" && fish_text "$BIN" >"$f"; } 2>/dev/null; then return; fi
		done
		say "note: could not set PATH for fish; run: fish_add_path '$BIN'"
	}
}

add_to_path() {
	case "$BIN" in *[\"\$\`\\]*) say "note: add $BIN to your PATH yourself"; return ;; esac
	line=$(path_line "$BIN")
	case "${SHELL:-}" in
	*/zsh)
		f=${ZDOTDIR:-$HOME}/.zshrc
		[ -f "$f" ] || { printf '' >>"$f"; } 2>/dev/null || say "note: cannot write $f; skipped it" ;;
	*/fish) add_to_fish ;;
	esac
	rc_files | while IFS= read -r f; do
		if grep -qxF -e "$line" "$f" 2>/dev/null; then continue; fi
		nl=""
		[ -z "$(tail -c1 "$f" 2>/dev/null)" ] || nl='\n'
		{ printf "$nl%s\n" "$line" >>"$f"; } 2>/dev/null || say "note: cannot write $f; skipped it"
	done
}

# Removes exactly the lines and files that add_to_path writes for this directory.
remove_from_path() { # bin-dir
	[ "${OPPI_NO_MODIFY_PATH:-}" != 1 ] || return 0
	line=$(path_line "$1")
	rc_files | while IFS= read -r f; do
		grep -qxF -e "$line" "$f" 2>/dev/null || continue
		t=$(mktemp) || { say "note: could not remove the oppi line from $f"; continue; }
		code=0
		grep -vxF -e "$line" "$f" >"$t" 2>/dev/null || code=$?
		# 1 means that no other line was left; more is an error, such as a full disk.
		# Writing in place keeps the file's mode, owner and symlink.
		if [ "$code" -gt 1 ] || ! { cat "$t" >"$f"; } 2>/dev/null; then say "note: cannot write $f; remove the line ending in '$MARK' yourself"; fi
		rm -f "$t"
	done
	fish_files | while IFS= read -r f; do
		if fish_ours "$f" "$1"; then rm -f "$f" || say "note: cannot remove $f"; fi
	done
}

our_link() { # path: a symlink to this install's launcher, however its directory was spelled
	target=$(readlink "$1" 2>/dev/null) || return 1
	case "$target" in /*/oppi) [ "$(phys "${target%/*}")" = "$(phys "$ROOT")" ] ;; *) return 1 ;; esac
}

# Directories in versions/ that this installer made: finished ones, or left behind by a killed run.
is_version() {
	[ -d "$1" ] && [ ! -L "$1" ] || return 1
	case "${1##*/}" in [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9]*) ;; *) return 1 ;; esac
}
remove_stages() {
	for d in "$ROOT"/versions/.stage.??????; do
		if [ -d "$d" ] && [ ! -L "$d" ]; then rm -rf "$d" || say "note: could not remove $d"; fi
	done
}

# Paths of this install that running programs have in their environment or arguments. The launcher puts
# versions/<id>/tools on PATH, so this finds sessions and the phone server (`oppi remote`).
in_use() {
	prefix=$(phys "$ROOT")/versions/
	# The second grep drops these greps' own arguments.
	cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' '\n' | grep -F -e "$prefix" | grep -vxF -e "$prefix" || true
}

uninstall() {
	if [ -d "$ROOT" ]; then
		[ -f "$ROOT/.oppi-root" ] || die "$ROOT was not created by this installer; not deleting it"
		lock
		trap 'rm -rf "$ROOT/.lock"' EXIT
		trap 'exit 130' INT TERM HUP
	fi
	running=$(in_use)
	unit=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/oppi-remote.service # written by `oppi remote install-service`
	grep -qF -e "$(phys "$ROOT")/oppi" "$unit" 2>/dev/null || unit=""
	for b in "$BIN" "$old_bin"; do
		[ -n "$b" ] || continue
		if our_link "$b/oppi"; then rm -f "$b/oppi"
		elif [ -e "$b/oppi" ]; then say "note: $b/oppi is not from this install; left alone"; fi
		remove_from_path "$b"
		[ "$old_bin" != "$BIN" ] || break
	done
	if [ -d "$ROOT" ]; then
		remove_stages
		for d in "$ROOT"/versions/*; do
			if is_version "$d"; then rm -rf "$d"; fi
		done
		rm -f "$ROOT/current" "$ROOT/.current.new" "$ROOT/oppi" "$ROOT/.oppi.new" "$ROOT/install.sh" "$ROOT/.oppi-root"
		rm -rf "$ROOT/.lock"
		rmdir "$ROOT/versions" 2>/dev/null || true
		rmdir "$ROOT" 2>/dev/null || say "note: $ROOT holds files that are not from this installer; kept them"
	fi
	if [ -n "$unit" ]; then
		say "note: the phone server's service is still set up. Remove it: systemctl --user disable --now oppi-remote; rm '$unit'"
	fi
	[ -z "$running" ] || say "note: oppi is still running in some terminal or as a server; stop it, its files are gone"
	say "removed. Settings, logins and sessions in ~/.pi were kept (rm -rf ~/.pi deletes them)."
}

# The `oppi` command: a small script in the install directory, symlinked from $BIN.
write_wrapper() {
	{
		printf '#!/bin/sh\n# oppi-installer\nroot=%s\n' "'$ROOT'"
		cat <<'W'
v=$(cd -P "$root/current" 2>/dev/null && pwd) || { echo "oppi: broken install; run the installer again" >&2; exit 127; }
# Appended, so your own node, rg and fd win.
PATH="$PATH:$v/tools"
[ ! -d "$v/node/bin" ] || PATH="$PATH:$v/node/bin"
# Not ones inherited from an older oppi, whose directory may be gone.
OPPI_PINNED=""
case "${OPPI_PI:-}" in "" | "${v%/*}"/*/pi) OPPI_PI="$v/pi" OPPI_PINNED=1 ;; esac # pinned: from the lockfile
case "${OPPI_NODE:-}" in "" | "${v%/*}"/*/run-node) OPPI_NODE="$v/run-node" ;; esac
export PATH OPPI_PI OPPI_NODE OPPI_PINNED
exec "$v/app/bin/oppi" "$@"
W
	} >"$ROOT/.oppi.new"
	chmod 755 "$ROOT/.oppi.new"
	mv -f "$ROOT/.oppi.new" "$ROOT/oppi"
	ln -s "$ROOT/oppi" "$BIN/.oppi.new.$$"
	mv -f "$BIN/.oppi.new.$$" "$BIN/oppi"
}

# run-node: the Node chosen at install time, whatever is on PATH later. pi: the locked Pi, run with it.
write_shims() {
	{
		echo '#!/bin/sh'
		if [ -n "$NODE" ]; then
			printf "node='%s'\n" "$NODE"
			echo '[ -x "$node" ] || { echo "oppi: $node is gone (Node upgraded or removed?); run the installer again" >&2; exit 127; }'
		else
			echo 'node="$(dirname "$0")/node/bin/node"'
		fi
		echo 'exec "$node" "$@"'
	} >"$stage/run-node"
	{
		echo '#!/bin/sh'
		echo 'd=$(dirname "$0")'
		echo 'exec "$d/run-node" "$d/app/lock/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" "$@"'
	} >"$stage/pi"
	chmod 755 "$stage/run-node" "$stage/pi"
	# Some versions of bin/oppi run the lockfile's own pi (`env node`) in preference to OPPI_PI.
	bin=$stage/app/lock/node_modules/.bin
	mkdir -p "$bin"
	rm -f "$bin/pi" # a symlink to cli.js: writing through it would overwrite Pi
	printf '#!/bin/sh\nexec "$(dirname "$0")/../../../../pi" "$@"\n' >"$bin/pi"
	chmod 755 "$bin/pi"
}

lock() {
	busy="another install is running (if not: rm -rf '$ROOT/.lock' '$ROOT/.lock.stale')"
	if ! mkdir "$ROOT/.lock" 2>/dev/null; then
		# Perhaps left behind by a killed install. Only one process at a time may look and clear it;
		# otherwise a second one could delete the lock that the first has just taken.
		mkdir "$ROOT/.lock.stale" 2>/dev/null || die "$busy"
		pid=$(cat "$ROOT/.lock/pid" 2>/dev/null || true)
		got=""
		if [ -n "$pid" ] && [ -d "/proc/$$" ] && [ ! -d "/proc/$pid" ]; then
			rm -rf "$ROOT/.lock"
			if mkdir "$ROOT/.lock" 2>/dev/null; then got=1; fi
		fi
		rmdir "$ROOT/.lock.stale"
		[ -n "$got" ] || die "$busy"
	fi
	echo $$ >"$ROOT/.lock/pid"
}

install_oppi() {
	detect_platform
	missing=""
	for c in bash tar gzip sha256sum awk; do have "$c" || missing="$missing $c"; done
	[ -z "$missing" ] || die "missing:$missing. Run: $(pkg_hint $missing)   then re-run this installer."

	if [ -d "$ROOT" ] && [ ! -f "$ROOT/.oppi-root" ] && [ -n "$(ls -A "$ROOT")" ]; then
		die "$ROOT exists and is not an oppi install"
	fi
	if { [ -e "$BIN/oppi" ] || [ -L "$BIN/oppi" ]; } && ! our_link "$BIN/oppi"; then
		die "$BIN/oppi exists and was not created by this installer (npm link?). Remove it first."
	fi
	mkdir -p "$ROOT/versions" "$BIN"
	: >>"$ROOT/.oppi-root"
	lock
	stage=""
	trap 'rm -rf "$stage" "$ROOT/.lock"' EXIT
	trap 'exit 130' INT TERM HUP
	remove_stages # left behind by a killed install
	stage=$(mktemp -d "$ROOT/versions/.stage.XXXXXX")
	mkdir "$stage/dl"

	get_source
	NODE="" NPM=""
	if system_node; then
		say "using your Node $("$NODE" --version) at $NODE"
		node_dir=${NODE%/*}
	else
		NODE="" NPM=""
		download_node
		NPM=$stage/node/bin/npm
		node_dir=$stage/node/bin
	fi

	say "installing Pi from the lockfile (npm verifies each package hash; this can take a minute)"
	# ~/.npmrc stays in effect for its registry, proxy and certificates; these flags undo settings that break this.
	(cd "$stage/app/lock" && PATH="$node_dir:$PATH" "$NPM" ci --location=project --global=false --dry-run=false --package-lock=true \
		--package-lock-only=false --install-strategy=hoisted --include=prod --include=optional --ignore-scripts --omit=dev \
		--no-audit --no-fund --no-update-notifier --loglevel=error --cache "$stage/dl/npm") ||
		die "npm ci failed; nothing was changed"
	download_tools
	write_shims
	rm -rf "$stage/dl"
	# A throwaway agent directory, so this check leaves ~/.pi untouched.
	mkdir "$stage/check"
	PI_OFFLINE=1 PI_CODING_AGENT_DIR="$stage/check" OPPI_PI="$stage/pi" OPPI_NODE="$stage/run-node" bash "$stage/app/bin/oppi" --version >/dev/null 2>"$stage/check/err" ||
		{ cat "$stage/check/err" >&2; die "oppi failed to start; nothing was changed"; }
	rm -rf "$stage/check"

	id=$(date -u +%Y%m%d%H%M%S)-$$
	prev=$(readlink "$ROOT/current" 2>/dev/null || true)
	chmod 755 "$stage"
	mv "$stage" "$ROOT/versions/$id"
	ln -sfn "versions/$id" "$ROOT/.current.new"
	# mv -T swaps the link atomically; without it (old busybox) there is a brief gap.
	mv -Tf "$ROOT/.current.new" "$ROOT/current" 2>/dev/null ||
		{ rm -f "$ROOT/current"; mv -f "$ROOT/.current.new" "$ROOT/current"; }
	# Keep this version, the previous one, and any that is still running: oppi reads some of its files late.
	running=$(in_use)
	for d in "$ROOT"/versions/*; do
		is_version "$d" || continue
		case "versions/${d##*/}" in "versions/$id" | "$prev") continue ;; esac
		case "$running" in *"/versions/${d##*/}/"*) ;; *) rm -rf "$d" || say "note: could not remove $d" ;; esac
	done
	write_wrapper
	# Kept for --uninstall and upgrades after a curl | sh install.
	printf '%s\n' "$BIN" >"$ROOT/.oppi-root"
	if [ -f "$ROOT/current/app/install.sh" ]; then cp "$ROOT/current/app/install.sh" "$ROOT/install.sh"; fi

	if [ -n "$old_bin" ] && [ "$old_bin" != "$BIN" ]; then
		if [ "$(phys "$old_bin")" != "$(phys "$BIN")" ] && our_link "$old_bin/oppi"; then
			if rm -f "$old_bin/oppi"; then say "removed the old $old_bin/oppi"; else say "note: could not remove $old_bin/oppi"; fi
		fi
		remove_from_path "$old_bin"
	fi

	say "installed: $BIN/oppi"
	[ -z "$running" ] || say "note: oppi programs that are already running keep their version, and keep working, until you restart them"
	case "$running" in
	*/remote/cli.mjs*) say "to restart the phone server: systemctl --user restart oppi-remote (or stop and start \`oppi remote\`)" ;;
	esac
	have git || say "note: git is not installed (recommended): $(pkg_hint git)"
	case ":$PATH:" in
	*":$BIN:"*) say "next: cd your-project && oppi    then /login" ;;
	*)
		[ "${OPPI_NO_MODIFY_PATH:-}" = 1 ] || add_to_path
		say "next: open a new terminal (or run: export PATH=\"$BIN:\$PATH\"), then cd your-project && oppi" ;;
	esac
}

main() {
	[ -n "${HOME:-}" ] || die "HOME is not set"
	case "${1:-}" in
	"" | --uninstall) [ $# -le 1 ] || die "usage: install.sh [--uninstall]" ;;
	-h | --help) echo "usage: install.sh [--uninstall]"; return ;;
	*) die "usage: install.sh [--uninstall]" ;;
	esac
	if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
		die "do not use sudo: oppi installs into your own home directory. Re-run without sudo."
	fi
	ROOT=${OPPI_HOME:-} BIN=${OPPI_BIN_DIR:-}
	self_dir="" # stays empty when piped into a shell
	case "$SELF" in install.sh | */install.sh) self_dir=$(phys "$(dirname "$SELF")") ;; esac
	# The copy of this script inside an install knows where that install is.
	if [ -z "$ROOT" ] && [ -n "$self_dir" ] && [ -f "$self_dir/.oppi-root" ]; then ROOT=$self_dir; fi
	ROOT=${ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/oppi}
	old_bin=""
	if [ -f "$ROOT/.oppi-root" ]; then old_bin=$(cat "$ROOT/.oppi-root"); fi
	BIN=${BIN:-${old_bin:-$HOME/.local/bin}}
	case "$ROOT$BIN" in *\'* | *"
"*) die "paths containing a single quote or a line break are not supported" ;; esac
	case "$ROOT" in /*) ;; *) die "OPPI_HOME must be absolute" ;; esac
	case "$BIN" in /*) ;; *) die "OPPI_BIN_DIR must be absolute" ;; esac

	# Run from inside oppi, PATH has the old version's own node, rg and fd, which will be deleted one day.
	newpath="" root=$(phys "$ROOT") IFS=: # not $path, which is special in zsh
	set -f
	for d in $PATH; do case "$d" in "$root"/versions/*) ;; *) newpath=$newpath:$d ;; esac; done
	set +f
	unset IFS
	PATH=${newpath#:}

	if [ "${1:-}" = --uninstall ]; then uninstall; else install_oppi; fi
}

main "$@" # last line, so a truncated download runs nothing
