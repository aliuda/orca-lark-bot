---
name: verify
description: Prove a change to this repo works end to end without touching the live plugin. Use before committing, opening a PR or reporting a change as done, and when asked to test, check, run or screenshot the plugin, its panel, the MCP bridge, the Python sidecar or the triage broker.
---

# Verify a change

Run from the repo root. Shell variables may not survive between tool calls, so run each block in one call.

## Never touch the live plugin

A copy of this plugin may be running in Orca on this machine and serving real Feishu chats.

- Work in a separate worktree, not in the folder Orca loaded the plugin from.
- Do not run `orca plugin dev load|reload|unload|watch|request|emit|hook`, or `orca plugin restart|enable|disable|install|update|uninstall`.
- Do not run `scripts/personal-web.mjs` with a real action, except against the stub below: it calls the live worker.
- Do not start `scripts/mcp-bridge.mjs` without the `ORCA_LARK_BRIDGE_RUNTIME` override below: by default it connects to the live worker.
- Do not send real Feishu messages. The tests use mock transports.

## Full gate (every change)

Needs `orca`, Node 20.6+ and `python3`. This copies your change, committed or not, to a temporary folder and checks it there, so your own files, `node_modules` and screenshots are never touched. The temporary `HOME` keeps a faulty change from overwriting the live bridge state in `~/.orca-lark-bot-bridge`.

```sh
T=$(mktemp -d); mkdir "$T/repo" "$T/home"; echo "copy: $T"
echo "--- not committed:"; git status --short --ignored
cp -p "$(git rev-parse --git-path index)" "$T/index"
TREE=$(export GIT_INDEX_FILE="$T/index"; git add -A && git write-tree); echo "checked tree: $TREE"
git archive "$TREE" | tar -x -C "$T/repo"
(
cd "$T/repo" || exit 1
orca plugin inspect . --json > "$T/inspect.json"; echo "inspect exit=$?"; grep '"message"' "$T/inspect.json"
npm install --no-package-lock --no-audit --no-fund > "$T/install.log" 2>&1; echo "install exit=$?"
HOME="$T/home" npm run verify > "$T/verify.log" 2>&1; echo "verify exit=$?"
grep -E '^ℹ (pass|fail|cancelled|skipped|todo)|# (SKIP|TODO)|"(scenario|issues|warnings)":|^Ran |^OK|^FAILED|✖|error TS' "$T/verify.log"
)
```

First read the "not committed" list. `!!` files are ignored by git and were **not** checked: if your change needs one, the result does not count.

After committing, run `git rev-parse 'HEAD^{tree}'`. It must equal `checked tree`; if not, the commit is not what was checked (for example a file left out, or staged content that differs from the working file). Commit or move aside what is left, then run the block again.

Pass means all of these:

- All three exits are 0. `inspect` hashes files the way install does and rejects symlinks, which `validate` misses. The `verify` steps are chained, so a failure hides every later step.
- `fail 0`, `cancelled 0`, `skipped 0` and `todo 0` for the TypeScript tests, and a bare `OK` for the sidecar tests. The gate exits 0 even when tests are skipped: report each `# SKIP`, `# TODO` or `OK (skipped=N)` as **not verified**, not as a pass.
- Every panel scenario lists `"issues": []` and `"warnings": []`.

After a fix, run the block again: the copy does not follow your edits. `package.json` lists the steps; to repeat one alone, run it inside `$T/repo`.

## Extra checks by kind of change

Run these from the repo root. They leave no files there.

| Changed | Also do |
| --- | --- |
| `src/` logic | Add or extend a `src/**/*.test.ts` that fails without the change |
| `src/panel.tsx` | Cover the new state in `src/panel.check.ts`, read its `summary` in the log, then take a screenshot |
| `scripts/mcp-bridge.mjs`, `src/bot/` | Drive the MCP bridge |
| `sidecar/personal-web/` | Drive the sidecar |
| `scripts/personal-web.mjs` | Drive the personal-web CLI: the gate does **not** load it |
| `tools/lark-triage-broker/` | Broker suite: `npm run verify` does **not** run it |
| Docs only | Run any command you changed |

### Drive the MCP bridge

The end-to-end path (bridge to callback server) is in `src/protocol-e2e.test.ts`, part of the gate. To see the real process answer:

```sh
T=$(mktemp -d); printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | ORCA_LARK_BRIDGE_RUNTIME="$T/none.json" node scripts/mcp-bridge.mjs; rm -rf "$T"
```

Pass: two JSON lines, ids 1 and 2, the second listing the `lark_bridge_*` tools.

### Drive the sidecar

```sh
T=$(mktemp -d); printf '%s\n' '{"id":"1","command":"ping"}' '{"id":"2","command":"status"}' '{"id":"3","command":"shutdown"}' | python3 -B sidecar/personal-web/sidecar.py --data-dir "$T/data"; echo "exit=$?"; rm -rf "$T"
```

Pass: a `ready` line, three responses with `"ok":true`, `exit=0`. This is offline; login and real messages need a personal account and are not covered.

### Drive the personal-web CLI

Fake `orca` and `python3` commands stand in, so nothing reaches the live worker or installs packages:

```sh
T=$(mktemp -d); N=$(command -v node)
printf '%s\n' '#!/bin/sh' 'echo "$4 $5" >> "$0.log"' 'echo "{\"ok\":true,\"result\":{\"name\":\"$5\",\"result\":{\"enabled\":true,\"state\":\"stub\"}}}"' > "$T/orca"
printf '%s\n' '#!/bin/sh' 'echo "$@" >> "$0.log"' > "$T/python3"; cp "$T/orca" "$T/orca-dev"; chmod +x "$T/orca" "$T/orca-dev" "$T/python3"
node --check scripts/personal-web.mjs; echo "syntax exit=$?"
for a in status enable disable logout; do HOME="$T" PATH="$T:/usr/bin:/bin" ORCA_CLI_COMMAND="$T/orca" "$N" scripts/personal-web.mjs $a; echo "$a exit=$?"; done
cat "$T/orca.log" "$T/python3.log"; rm -rf "$T"
```

Pass: every exit is 0, each action prints `"state":"stub"`, and the logs show `personalWeb.status`, then `status` and `enable`, then `disable`, then `logout`, plus one `installer.py --prepare`. **Not verified** by this: `login` (needs a terminal and a QR scan) and the real worker's answers.

### Broker suite

```sh
/usr/bin/python3 -B -m unittest discover -s tools/lark-triage-broker
```

It needs the pinned macOS stack described in [its README](../../../tools/lark-triage-broker/README.md#tests).
Known failure on unmodified code: `test_selftest_privacy`. Its fixture timestamp in `selftest.py` is fixed at 2026-11-26 and the broker drops messages older than 25 days. Any other failure is yours. Delete this note once the fixture is fixed.

### Panel screenshot

**Not verified:** Orca refused this command because its window was visible. It only works while the window is hidden or minimized. Do not hide the window or take focus yourself; if it is refused, report the screenshot as not done and rely on the scenario `summary` in the gate log.

```sh
orca plugin shot . --scenario paired_idle --out "$(mktemp -d)/panel.png" --json
```

It should print the `path` of a PNG; open it and look. Always pass `--scenario`: without it the command captures the live panel, with real data.

## Clean up

Delete only the temporary folder printed as `copy:` (and the screenshot's, if any). Do not delete `node_modules` or `.orca` in the repo: they are not from this run.

## Report

Give each command with its result, and name anything skipped and why. For a behaviour change, show that the check can fail: break the code, see it fail, then revert.
