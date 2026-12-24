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
- Do not run `scripts/personal-web.mjs` with a real action: it calls the live worker.
- Do not start `scripts/mcp-bridge.mjs` without the `ORCA_LARK_BRIDGE_RUNTIME` override below: by default it connects to the live worker.
- Do not send real Feishu messages. The tests use mock transports.

## Set up

Needs `orca`, Node 20.6+ and `python3`. There is no lockfile, so stop npm from creating one:

```sh
npm install --no-package-lock --no-audit --no-fund
```

## Full gate (every code change)

The temporary `HOME` keeps a faulty change from overwriting the live bridge state in `~/.orca-lark-bot-bridge`.

```sh
T=$(mktemp -d); HOME="$T" npm run verify > "$T/verify.log" 2>&1; echo "exit=$?"
grep -E '^ℹ (pass|fail|skipped)|"(scenario|issues|warnings)":|^Ran |^OK|^FAILED|✖|error TS' "$T/verify.log"
echo "log: $T/verify.log"
```

Pass means all of these:

- `exit=0`. The steps are chained, so a failure hides every later step. `exit=127` with `tsc: command not found` means set-up was skipped.
- `fail 0` for the TypeScript tests, and `OK` for the sidecar tests.
- Every panel scenario lists `"issues": []` and `"warnings": []`.

`package.json` lists the steps. After `npm run types` has run once, each can be run alone, for example `npm run typecheck`.

## Extra checks by kind of change

| Changed | Also do |
| --- | --- |
| `src/` logic | Add or extend a `src/**/*.test.ts` that fails without the change |
| `src/panel.tsx` | Cover the new state in `src/panel.check.ts`, read its `summary` in the log, then take a screenshot |
| `scripts/mcp-bridge.mjs`, `src/bot/` | Drive the MCP bridge |
| `sidecar/personal-web/` | Drive the sidecar |
| `tools/lark-triage-broker/` | Broker suite: `npm run verify` does **not** run it |
| `orca-plugin.json`, new or moved files | Package check |
| Docs only | Package check; run any command you changed |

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

### Broker suite

```sh
/usr/bin/python3 -B -m unittest discover -s tools/lark-triage-broker
```

It needs the pinned macOS stack described in [its README](../../../tools/lark-triage-broker/README.md#tests).
Known failure on unmodified code: `test_selftest_privacy`. Its fixture timestamp in `selftest.py` is fixed at 2026-11-26 and the broker drops messages older than 25 days. Any other failure is yours. Delete this note once the fixture is fixed.

### Package check

`orca plugin inspect` hashes files the way install does. It rejects symlinks that `validate` misses, including those in `node_modules`, so run it on a clean export of the **committed** tree:

```sh
T=$(mktemp -d); git archive HEAD | tar -x -C "$T"; orca plugin inspect "$T" --json > "$T.json"; echo "exit=$?"; rm -rf "$T" "$T.json"
```

Pass: `exit=0`. Do not commit symlinks.

### Panel screenshot

**Not verified:** Orca refused this command because its window was visible. It only works while the window is hidden or minimized. Do not hide the window or take focus yourself; if it is refused, report the screenshot as not done and rely on the scenario `summary` in the gate log.

```sh
orca plugin shot . --scenario paired_idle --json
```

It should write a PNG under `.orca/shots/`; open it and look. Always pass `--scenario`: without it the command captures the live panel, with real data.

## Clean up

```sh
rm -rf node_modules .orca; git status --short
```

Also delete the gate's `$T` folder. Only your intended files should remain in the status.

## Report

Give each command with its result, and name anything skipped and why. For a behaviour change, show that the check can fail: break the code, see it fail, then revert.
