# Lark Triage Broker · P0.1 shadow pilot

Item 232, P0.1. The plugin's read-only `@Owner` watch writes batched envelopes into a local inbox. This Broker ingests them into an isolated `shadow-pilot.db` and classifies each trigger as `needs_you`, `fyi` or `ignore`. Classification runs on the installed native **DSH 0.2.2-rc.5**, using a zero-tool, empty-bundle headless profile inside a macOS Seatbelt `(deny default)` sandbox. The child can reach the network only through the Broker's allowlist proxy.

P0.1 boundaries:

- **Shadow only.** The DB is always `shadow-pilot.db` with `role = shadow`. The Broker refuses any path under `~/.orca`, so it never touches `~/.orca/bots/anna/` or Anna's hourly poll.
- **No notifications.** Owner DM notifications are off (`notify: off`). Every outbox row stays `held`. There is no `/callback/notify-owner`, no migration and no supervisor. Those belong to P0.2 / P1.
- **No secrets on disk.** The DSH API key lives in the login Keychain. It is read at classification time and reaches the sandboxed child only through its environment (`PILOT_DSH_API_KEY`). It never appears in argv, files, the plist, the policy or the logs.

Pure Python 3.9 standard library plus `sqlite3`, with no pip dependencies. The Orca plugin never imports any of this.

## Files

| File | Purpose |
| --- | --- |
| `triage_broker.py` | CLI and LaunchAgent entry point (`init-shadow`, `configure-dsh`, `health-check`, `drain`, `status`, `shadow-report`, `doctor`, `selftest`) |
| `schema.py` | The 14-table r5/r6.1 DDL, its 2 triggers and 4 indexes, verbatim, plus strict envelope and decision validators |
| `broker_db.py` | Connection helper (enforced pragmas, shadow guard), admission, leases with dynamic placeholders fenced by `lease_token`, held-health lifecycle, retention, transitions, the dual-clock send-claim SQL |
| `proxy.py` | Allowlist `CONNECT` proxy on `127.0.0.1:<ephemeral>`. Only the `baseURL` host:port is allowed, and the SNI must match. Audit entries are `(decision, host, port, bytes_up, bytes_down)` only |
| `dsh_classifier.py` | Profile writer, Seatbelt policy generator, NDJSON validator, Keychain loader, fingerprint, sandboxed run with reaping and `run_root` deletion |
| `selftest.py` | Privacy sentinel scan, retention check, Seatbelt denial probe, mock-wire zero-tool check |
| `mock_messages.py` | Test-only mock TLS/SSE Messages endpoint |
| `triage-rubric.v1.md` | The trusted rubric, passed as `system-prompt.personaPrefix` and never in stdin |
| `com.orca.lark-triage-broker.plist.example` | User LaunchAgent example |
| `fixtures/plugin-watch-envelope.json` | Cross-layer contract. The plugin test must reproduce it byte for byte, and the Broker test ingests it |

## Install the shadow pilot

```sh
cd tools/lark-triage-broker
ROOT="$HOME/Library/Application Support/orca-lark-events"   # same folder as the plugin's watchInboxDir default

/usr/bin/python3 -I triage_broker.py --root "$ROOT" init-shadow
/usr/bin/python3 -I triage_broker.py --root "$ROOT" configure-dsh \
  --base-url https://<approved-messages-origin>/anthropic \
  --model DeepSeek-V4.1-Flash-1017-Cadk --effort low \
  --keychain-service orca-lark-triage-dsh --keychain-account pilot \
  --daily-launch-cap 400 --hourly-launch-cap 60
```

`configure-dsh` saves only non-secret settings to `broker.json` (mode 0600). It then prints the one-line command to store the scoped key:

```sh
security add-generic-password -U -s orca-lark-triage-dsh -a pilot -w
```

With `-w` as the last option, `security` prompts for the key, so it never lands in argv or shell history.

Then:

```sh
/usr/bin/python3 -I triage_broker.py --root "$ROOT" doctor         # PASS/FAIL per check
/usr/bin/python3 -I triage_broker.py --root "$ROOT" selftest       # privacy, retention, Seatbelt probe, mock wire
/usr/bin/python3 -I triage_broker.py --root "$ROOT" health-check   # real route: synthetic positive + negative probe
```

Until `health-check` is green, every real observation is held as `held_health` and nothing is sent to the model. A green probe releases valid held rows back to `admitted` in one transaction. Held rows older than 7 days become `expired_health`.

Install the LaunchAgent from the plist example (see the comments in that file). Then, in the Orca plugin settings:

- set **@Owner Watch Groups** to the one pilot group (`oc_…`);
- keep **Text Mode** at `full` (redacted text), or choose `metadata_only` (no message text at all, and no model call).

The bot needs `im:message.group_msg` to see messages that don't @-mention it.

## How a classification runs

1. Lease a group of observations that share one `binding_key`, and reserve a launch against the hourly and daily caps. Then render the bounded `UNTRUSTED_OBSERVATION_ONLY` input (at most 12,000 characters and 24 KB).
2. Create a per-run `0700` `run_root/{cwd,home,dsh,agents,tmp}` and write `$DSH_HOME/profiles/triage/package.json` (`bundles: []`) plus `cordis.patch.yml` with the exact 12 rows. The rubric goes in through `personaPrefix`, and template syntax (`{{`, `{%`) is rejected.
3. Start the allowlist proxy, generate `triage.sbpl`, and run:
   `/usr/bin/sandbox-exec -f triage.sbpl <physical node> <dsh>/lib/bin.js --profile triage --json -`
   - The child gets an allowlisted environment only. No `NODE_OPTIONS`, `ALL_PROXY`, `NO_PROXY`, ambient keys or `ORCA_*` variables.
   - The process runs in a new session with `close_fds`, and the observation is passed only on stdin.
   - Limits: 90 s wall time, then SIGTERM, then SIGKILL to the process group; stdout capped at 256 KB; stderr is length-counted only.
4. Validate the NDJSON stream:
   - one opening `session` event and a single terminal `final` with the same `sessionId`, with `reason.kind == "completed"` and exit code 0;
   - **no** `tool_call`, `tool_result` or `error` events, and nothing beyond turn 1 / step 1.
5. Parse `final.text` as one bare JSON object. Validate it strictly: exactly one decision per expected `message_id`, `class` from the enum, `reason` at most 200 characters, `confidence` in [0, 1].
6. Decision, outbox (`held`) and `notified_revision` commit in one transaction fenced by `lease_token`. Reap the child and delete `run_root` in `finally`.

Failure kinds `fingerprint_mismatch`, `keychain_unavailable`, `policy_denied`, `spawn_failed`, `dsh_version`, `rubric_invalid` and `composition_invalid` turn health red. The group goes back to `held_health`, and there is no fallback of any kind. Other failures retry after 60 s, and after 3 attempts the observation is `failed` with a fixed, held DM.

The fingerprint covers:

- the physical Node path and its SHA-256, and the size and mtime of every non-system dylib in its closure;
- the DSH version plus the SHA-256 of its manifest and `bin.js`;
- `baseURL`, the model, the effort and the rubric SHA-256;
- the SHA-256 of the adapter and proxy code.

Any change turns health red until a new `health-check` passes.

## Seatbelt policy, as verified on this Mac

Verified on macOS 27.0.1 (build 26A434), Node 26.13.0 (Homebrew), DSH 0.2.2-rc.5 and `/usr/bin/sandbox-exec`, starting from `(deny default)`. Every grant below was required by a real run:

| Grant | Why |
| --- | --- |
| `process-exec` on the physical node binary only | `sandbox-exec` execs it. Nothing else may exec (`(deny process-fork)` is also explicit) |
| `file-read*` + `file-map-executable` on each non-system dylib in Node's closure **and every symlink hop** of its install name (`/opt/homebrew/opt/<keg>` → `../Cellar/<keg>/<ver>` → `lib/libX.N.dylib` → `libX.N.M.dylib`) | dyld opens the install-name path, and the policy must admit each hop. The Broker computes the closure from the Mach-O load commands in pure Python, with no `otool` dependency |
| `file-read*` + `file-map-executable` on `/usr/lib`, `/System/Library/{Frameworks,PrivateFrameworks}` and the dyld shared cache (`/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld`) | System images |
| `file-read*` on `/` and on `/dev/null` (plus `file-write-data` on `/dev/null`) | dyld aborts without them |
| Named `sysctl-read` entries (`kern.ostype`, `kern.osrelease`, `kern.version`, …, plus the `hw.` and `machdep.cpu.` prefixes) | `uname()` and CPU/memory info (`os` module). Without them Node asserts in `GetOSInformation` |
| `file-read*` on the Homebrew OpenSSL `openssl.cnf` and `cert.pem` chain | Node aborts at startup without the OpenSSL config |
| `file-read*` + `file-map-executable` on the read-only DSH package | JS sources and the bundled `.node` addon |
| `file-read*` + `file-write*` on the physical `run_root` only | Profile, `cordis.yml`, `.anonymous-user-id` |
| `(deny network-outbound)` followed by `(allow network-outbound (remote ip "localhost:<proxy port>"))` | The only allowed destination. The probe confirms last-match-wins: other loopback ports and direct remote addresses get EPERM |
| Final explicit denies | `~/.orca`, `~/.dsh`, `~/.dsh-tui`, `~/.lark-cli`, `~/.orca-lark-bot-bridge`, `~/.ssh`, `~/.claude`, `~/.codex`, `~/Library/Keychains`, the DB, inbox, staging, rejected, logs, `broker.json` and the rubric |

No `mach-lookup`, IPC or generic network grants are needed. The denial probe (`selftest` / `health-check`) runs Node itself under the same policy shape and expects these results:

- out-of-root read: EPERM
- `~/.orca` listing: EPERM
- DB read: EPERM
- out-of-root write: EPERM
- spawning `/bin/echo`: EPERM
- another loopback port: EPERM
- direct remote connection: EPERM
- the proxy: allowed

## Practical adjustments to the design

- **`NARB_DISABLE_NATIVE_CACHE=1`.** DSH's `node-addon-native-custom-loader` copies a native `.node` into `TMPDIR` and `dlopen`s it, which would force executable mappings from the writable `run_root`. With the variable set, the addon loads in place from the read-only package, so `file-map-executable` never covers a writable path.
- **Envelope field names.** The plugin envelope uses the design's exact r5/§1.4 names, `produced_at_ms` and `recipient_binding: {type: "bot_owner", app_id, pairing_epoch}`. `binding_key = bot:<epoch>` and `recipient_scope = bot:<app_id>:<epoch>` are derived from them as specified in §3.3.
- **Shared root.** The Broker root defaults to the plugin's `watchInboxDir` default, `~/Library/Application Support/orca-lark-events` (one tree with `staging/`, `inbox/`, `rejected/`, `logs/`, `run/`). The plugin pre-creates its own `0700` staging and inbox leaves if they are missing.
- **The proxy cannot validate upstream TLS.** An opaque `CONNECT` proxy never sees plaintext. It enforces host:port plus SNI, and Node validates the certificate. The mock-server tests pass a test CA via `NODE_EXTRA_CA_CERTS` inside `run_root`. That hook, and the proxy's resolve map for the non-loopback test hostname, are constructor-only test parameters and cannot be set from `broker.json`.
- **Loopback bypass.** A `baseURL` with an IP literal or `localhost` is rejected, because DSH bypasses proxies for loopback origins.
- **Retention while notifications are off.** Entities whose `needs_you`/`fyi` notification is `held` stay protected by the design's dependency rule (`notified` duty pending, outbox `held`). In the shadow pilot they are removed when `shadow-pilot.db` is deleted at the end of P0.1.
- **`health-check` costs two model launches**, a synthetic positive and a synthetic negative. They count against the same launch caps.

## Tests

```sh
/usr/bin/python3 -m unittest discover -s tools/lark-triage-broker -v
```

No network is needed. `RealSeatbeltDshTests` runs the real DSH under `/usr/bin/sandbox-exec` through the real proxy against `mock_messages.py`, a TLS/SSE server for the non-loopback name `mock-messages.triage.test`, which the test proxy resolves to `127.0.0.1`. It proves:

- the Seatbelt denials;
- that DSH talks only through the proxy;
- a wire body with no `tools`, the exact `system` rubric, the exact model and `output_config.effort == "low"`;
- that a synthetic `tool_use` executes nothing and is rejected;
- inbox → shadow DB decisions with the real classifier;
- `health-check` release of held rows;
- timeout reaping and `run_root` deletion.

The class skips itself on machines without the pinned stack.
