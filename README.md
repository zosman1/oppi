<p align="center"><img src="assets/oppi-logo.svg" alt="oppi logo" width="160"></p>

# oppi

oppi is [Pi](https://github.com/earendil-works/pi) 1.11.0 plus Pi extensions. The core one, `extension/oppi.ts`,
replaces Pi's four tools and its system prompt, based on findings in the Harness Leaderboard trajectories; it is
the only one a benchmark run loads. The others add the interactive features below.

The installed Pi is pinned in `lock/`. Benchmark runs use the leaderboard's own lockfile instead (`oppi_harbor/lock/`,
Pi 1.2.0), so that results stay comparable; the tests run with both.

The model, compaction, reasoning replay, sessions and JSON output all stay Pi's. On the leaderboard, Pi is
already among the cheapest harnesses and replays reasoning, so oppi starts from it and changes only the tools
and the prompt.

## Quickstart (Linux)

```bash
git clone https://github.com/huggingface/oppi && cd oppi
sh install.sh        # no sudo; installs into ~/.local and adds `oppi` to your PATH
cd ~/your-project
oppi                 # open a new terminal first if `oppi` is not found
```

On first run with no model, a setup wizard opens (also `/setup`): Hugging Face, Anthropic, OpenAI, or a local
server (Ollama, llama.cpp, vLLM). Note that free Hugging Face accounts have no included Inference Providers
credits, and that `/login` shows API keys as you type them.

## Interactive use

These apply in the terminal UI. `--print` and `--mode json` runs load none of these commands or tools.

| Command or key | What it does |
|---|---|
| `/help`, `?` | Commands and keys |
| `/doctor` | Check the install and say how to fix problems |
| `/init` | Write or improve `AGENTS.md` for the project |
| `/plan`, `/permissions`, Shift+Tab | Plan before changing anything; switch permission mode |
| `/rewind`, Esc Esc | Restore files and/or the conversation to before an earlier prompt. Changes made by bash are not tracked |
| `/clear`, `/cost`, `/config`, `/todos` | New conversation; usage; settings; the agent's task list |
| `/commit`, `/review` | Commit the current changes; review them |
| `/branch` | Go on in a copy of this conversation. oppi offers it when the conversation is already open in another terminal |
| Ctrl+C, Esc | Interrupt. Ctrl+C twice exits when idle |
| Ctrl+R | Search earlier prompts |

### Adding files

- `@path` adds a file to your message; `@path#10-20` adds only those lines; `@folder/` adds a listing.
- Drop files onto the terminal, or paste a screenshot or copied file with Ctrl+V. Images become `[Image #1]`.
  Pasting needs `wl-clipboard` (Wayland) or `xclip` (X11).
- PDF, Word, Excel and Jupyter files are converted to text, within size limits. PDFs need `poppler-utils`.
- `/add-dir PATH` makes a folder outside the project available to `@`.
- Files that look like secrets (`.env`, private keys, credential files) are never added automatically. The agent's
  own tools can still open them.

### Permissions

The default is `auto`: file edits never ask, wherever the file is (including `~/.bashrc` or `.git/hooks`), and
ordinary commands run without asking. It asks before clearly destructive or outward-facing commands: deletes
outside the project (temporary folders excepted), force-pushes, discarding uncommitted work, `sudo`, `curl | sh`,
publishing and deploying.

This catches mistakes. It is **not a sandbox**: it cannot see inside scripts, MCP tools run unasked, and a command
the agent runs has the same access as you, so it could even answer the prompts. The other modes are `default`,
`accept-edits`, `plan` and `bypass` (`--permission-mode`, `OPPI_PERMISSION_MODE`). A session you continue
comes back in the stricter of its last mode and the one you start with.

### From your phone

Follow a session live, send messages and photos, stop it, answer questions, switch mode or model, see changes and
start new sessions. It is off until you turn it on, and runs only on your computer.

```bash
oppi remote enable            # share sessions from now on (or type /remote in a single one)
oppi remote                   # start the server, on 127.0.0.1 only
oppi remote pair              # in another terminal: a code to scan, valid once for 5 minutes
```

To reach it from a phone:

1. Install [Tailscale](https://tailscale.com/download) on the computer and the phone, signed in to the same account.
2. On the computer, run `sudo tailscale serve --bg 8787`. It prints an address like `https://my-pc.example.ts.net`.
3. Allow that name: `oppi remote allow-host my-pc.example.ts.net`.
4. Run `oppi remote pair` and scan the code.

From another computer, `ssh -N -L 8787:127.0.0.1:8787 user@host` also works. Starting sessions from the phone needs
`tmux`; `tmux ls` lists them, and `tmux attach -t NAME` opens one in a terminal.
`oppi remote install-service` keeps the server running in the background.

**A paired phone can do anything you can do in a terminal, and stays paired until you remove it.** If you lose it,
run `oppi remote devices` and `oppi remote revoke ID`. Never put the server on the internet (no Tailscale Funnel,
no router port forwarding), and don't use it on a computer other people have accounts on: while the server is
stopped, another local user could take its place.

`/push setup` sends an alert through [ntfy](https://ntfy.sh) when a run of at least 60 seconds finishes, a run
fails, or oppi has waited 30 seconds for you. Alerts contain the computer's name and a session id, never code, commands or prompts.

### Settings

`OPPI_NOTIFY=0` turns off desktop notifications and `OPPI_PUSH=0` phone alerts. `OPPI_MINIMAL=1` (with the `oppi`
command) loads only the core tools and prompt: no permission checks and none of the features above. To update,
run `git pull` and then `sh install.sh` in the folder you cloned. `sh ~/.local/share/oppi/install.sh --uninstall` removes oppi and keeps `~/.pi` (sessions and
logins).

## What changes, and why

| finding (leaderboard trajectories) | Pi 1.2.0 | oppi |
|---|---|---|
| Harnesses that kill background processes fail service tasks: openclaw passes 0–6% vs 45–87% for other harnesses; deepseek-harness `nohup` 2/49 vs `setsid` 19/20 | On timeout, kills the whole process group, background jobs included. A server started with `&` and no redirect dies of SIGPIPE once the call returns (tests: `bg_server_no_redirect`, `timeout_keeps_bg`) | Output goes to a file, not a pipe. On timeout only the foreground is stopped (SIGINT, then SIGKILL); background jobs are recognised and left alone. Servers survive in both tests |
| Commands with no time limit eat the budget: one pi `tesseract` call used 1,641 of 1,800 s | No default timeout | 300 s default (`OPPI_BASH_TIMEOUT`), stated in the tool description and the prompt. On timeout the result says what happened and how to get more time or use the background |
| Truncation side matters: last error in the tail in 66% of long outputs, first error in the head in 33% | Keeps only the last 2,000 lines / 50 KB | Keeps 1/3 head and 2/3 tail of 12,000 chars, cut on line boundaries. The marker gives counts, the saved full-output path, and `grep -n` / `sed -n` hints |
| Progress bars waste tokens | Every `\r` frame is kept | Each line keeps only the text after its last `\r` |
| Images without filenames make the model guess which image is which | `Read image file [image/png]` | `Image /app/chart.png [image/png]` |
| A bare "success" after an edit leads to re-reads (15–27% vs 9–12% when a diff is returned) | `Successfully replaced 2 block(s) in m.py.` | The changed lines with line numbers (pi's own diff, capped at 3,000 chars) |
| Multi-edit saves calls (pi and openclaw ≈1.6 edits per call) | `edits[]` | Kept, with a shorter schema and a prompt line asking for one call per file |
| Silent or vague argument errors (qwen-code `read_file {"path"}` → `""`) | Rejects `file_path`, `cmd`, `old_string`, `timeoutSeconds` (ignored silently) | Accepts these aliases. A missing argument is reported with every parameter the tool takes |
| Fixed overhead per call drives cost (pi 2.0k tokens vs 5.6–21.8k) | System prompt + tools ≈ 1,480 tokens (includes a Pi-documentation block) | ≈ 820 tokens |
| Instructions that override the task (kimi-code's date reminder) | — | The prompt says to prefer the task's own facts (dates, versions, paths, data). No date injection, no web tools |
| Persona chatter or questions to a user who isn't there | — | "No one will answer questions: work until the task is fully done, verify, then summarise." |
| Tools the model doesn't have (codex `apply_patch`) | Prompt says "you may have access to other custom tools" | The prompt lists only the tools that are active |
| Streamed tool updates can blow the sandbox's 64 MiB output cap (the leaderboard's oh-my-pi note) | `tool_execution_update` events on every output chunk | No streamed updates in `--print` and `--mode json` runs (the terminal UI does show live output) |

Kept from Pi: reasoning replay (never dropped), sessions and compaction, the read tool's limits and its
text-only notice (`[Current model does not support images…]`), and the edit matching and errors.

## Use

```bash
cd lock && npm ci --ignore-scripts && cd ..     # Pi 1.11.0, pinned
bin/oppi --print "fix the failing test"         # any pi flag works; it is pi --extension extension/oppi.ts
```

### As a Pi package

oppi is also a Pi package (`package.json`, `pi.extensions`), so an existing Pi install can load it:

```bash
pi -e git:github.com/huggingface/oppi           # one run, nothing saved
pi install --local git:github.com/huggingface/oppi@v0.1.0   # this project only (.pi/settings.json)
pi install npm:@huggingface/oppi@0.1.0          # once published: npm publish --access public
```

oppi replaces Pi's tools and system prompt, so a personal (global) `pi install` changes every Pi session;
prefer `-e` or `--local`. Pi's own packages are `peerDependencies` (`"*"`): Pi provides them to extensions.

Settings (environment): `OPPI_BASH_TIMEOUT` (seconds, default 300), `OPPI_MAX_OUTPUT_CHARS` (default 12000),
`OPPI_OUTPUT_DIR` (default `/tmp/oppi-output`).
