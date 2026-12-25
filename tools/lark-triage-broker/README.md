# Lark Triage Broker · P0.1 shadow pilot

This is an optional, separately installed companion to the plugin. It is not needed for the Feishu bridge, and the plugin never installs or starts it. The plugin's read-only `@Owner` watch writes batched envelopes into a local inbox. This Broker ingests them into an isolated `shadow-pilot.db` and classifies each trigger as `needs_you`, `fyi` or `ignore`.

Classification runs on a native **DSH 0.2.2-rc.5** installation, with a zero-tool, empty-bundle headless profile. DSH runs inside a macOS Seatbelt `(deny default)` sandbox. The child can reach exactly one TCP port: the Broker's **trusted forwarder** on loopback. The forwarder holds the credential and enforces the approved request shape.

External requirements, none of which ship with this repository: macOS, Node, DSH at that exact version, and your own access to an approved Messages-compatible endpoint. Without them, leave the Broker uninstalled. If the plugin's watch is on while no Broker runs, envelopes simply stay in the local inbox.

P0.1 boundaries:

- **Shadow only.** The DB is always `shadow-pilot.db` with `role = shadow`. The Broker refuses any root inside a protected tree such as `~/.orca`. It checks this by physical identity, so it never touches a production Bot's live directory or its existing scheduled jobs.
- **No notifications.** Owner DM notifications are off (`notify: off`), and every outbox row stays `held`. There is no `/callback/notify-owner`, no migration and no supervisor. Those belong to P0.2 / P1.
- **The key never enters the sandbox.** The DSH API key lives in the login Keychain. The Broker reads it at classification time and hands it only to its own in-process forwarder, which adds `x-api-key` upstream. The child's `PILOT_DSH_API_KEY` is the fixed placeholder `broker-injected-credential`. The key never appears in argv, the child environment, any file, the plist, the policy or the logs.

Pure Python 3.9 standard library plus `sqlite3`, with no pip dependencies. The Orca plugin never imports any of this.

## Files

| File | Purpose |
| --- | --- |
| `triage_broker.py` | CLI and LaunchAgent entry point (`init-shadow`, `configure-dsh`, `health-check`, `drain`, `status`, `shadow-report`, `doctor`, `selftest`) |
| `schema.py` | The 14-table r5/r6.1 DDL, its 2 triggers and 4 indexes, verbatim. Also the strict inbox parser (bounded depth, no duplicate keys or NaN, encodable UTF-8, 16 KB producer limit) and the envelope and decision validators |
| `broker_db.py` | Connection helper (enforced pragmas, shadow guard), admission (with the 25-day stale-IM rule), single-scope leases fenced by `lease_token`, the held-health lifecycle, binding reconciliation, rolling launch caps, retention, transitions, the dual-clock send-claim SQL |
| `proxy.py` | The trusted HTTP→HTTPS forwarder: one approved upstream, credential injection, request-shape enforcement, a content-free audit ring |
| `dsh_classifier.py` | Profile writer, Seatbelt policy generator, NDJSON grammar validator, Keychain loader, install snapshot and fingerprint, orphan recovery, sandboxed run with one absolute deadline and `run_root` deletion |
| `selftest.py` | Privacy sentinel scan, retention check, Seatbelt denial probe, mock-wire zero-tool check |
| `mock_messages.py` | Test-only mock TLS/SSE Messages endpoint |
| `triage-rubric.v1.md` | The trusted rubric, passed as `system-prompt.personaPrefix` and never in stdin |
| `com.orca.lark-triage-broker.plist.example` | User LaunchAgent example |
| `fixtures/plugin-watch-envelope.json`, `fixtures/plugin-watch-binding.json` | Cross-layer contract. The plugin tests reproduce the envelope byte for byte, and the Broker tests ingest both files |

## Install the shadow pilot

```sh
cd tools/lark-triage-broker
ROOT="$HOME/Library/Application Support/orca-lark-events"   # same folder as the plugin's watchInboxDir default

/usr/bin/python3 -I triage_broker.py --root "$ROOT" init-shadow
/usr/bin/python3 -I triage_broker.py --root "$ROOT" configure-dsh \
  --base-url https://<approved-messages-origin>/anthropic \
  --model <approved-model-id> --effort low \
  --keychain-service orca-lark-triage-dsh --keychain-account pilot \
  --daily-launch-cap 400 --hourly-launch-cap 60
```

`--model` is required and has no default: pass the model ID your endpoint has approved. It is saved in `broker.json`, which the LaunchAgent reads, so the plist needs no model setting. An existing `broker.json` keeps its saved model.

`configure-dsh` validates the Keychain identifiers with the same rule the loader uses (`[A-Za-z0-9][A-Za-z0-9._-]*`; the account may also contain `@`). It saves only non-secret settings to `broker.json` (mode 0600), including the Node and DSH paths it will execute. It then prints the one-line, `shlex`-quoted command to store the scoped key:

```sh
security add-generic-password -U -s orca-lark-triage-dsh -a pilot -w
```

With `-w` as the last option, `security` prompts for the key, so it never lands in argv or shell history.

Then:

```sh
/usr/bin/python3 -I triage_broker.py --root "$ROOT" doctor     # PASS/FAIL per check
/usr/bin/python3 -I triage_broker.py --root "$ROOT" selftest   # privacy, retention, Seatbelt probe, mock wire
```

Install the LaunchAgent from the plist example (see the comments in that file). Then, in the Orca plugin settings:

- set **@Owner Watch Groups** to the one pilot group (`oc_…`);
- keep **Text Mode** at `full` (redacted text), or choose `metadata_only` (no message text at all, and no model call).

The bot needs `im:message.group_msg` to see messages that don't @-mention it.

### Health check runs in the LaunchAgent's own context

An approval is valid only in the launch context that produced it. The Broker records `launchagent` when launchd sets `XPC_SERVICE_NAME` to the agent label, and `interactive` otherwise. The Keychain ACL, environment and sandbox behaviour of a login shell are not those of the agent, so an interactive `health-check` never authorizes the LaunchAgent. Accept the real route **from the agent itself**:

```sh
launchctl kickstart -k gui/$(id -u)/com.orca.lark-triage-broker
/usr/bin/python3 -I triage_broker.py --root "$ROOT" status    # health.status == green, context == launchagent
```

On each start, the agent runs the synthetic acceptance itself when:

- health was never checked;
- the red backoff (15 min → 30 min → 1 h) has elapsed;
- the 7-day re-validation is due;
- the current approval belongs to another context.

The interactive `health-check` command remains a diagnostic. An interactive `drain` never classifies, re-probes or revokes an approval that belongs to the agent; it leaves the work `admitted` for the agent. Until the agent's approval is green, real observations are held as `held_health` and nothing is sent to the model.

The acceptance is all-or-nothing:

1. The Seatbelt denial probe runs with the **same Node and DSH paths** the classifier uses (`probe_ok`).
2. Two synthetic classifications follow, a positive and a negative. The forwarder must have audited each wire request exactly once as `allow`/`approved`/HTTP 200, and both classes must match.
3. The fresh fingerprint must be unchanged at the end.

Only then is `{fingerprint, content_sha256, context}` recorded and held work released. Held rows older than 7 days become `expired_health` first, in the same transaction, so a 31-day hold is never released.

`content_sha256` is the full content digest of Node, its dylib closure and every DSH file. It takes about 3 minutes on the 1.3 GB installation. It is recomputed only when the metadata fingerprint changes.

## The plugin binding record

The plugin publishes `watch-binding.json` (0600, written atomically) in the shared root:

```json
{"schema_version":1,"kind":"watch_binding","active":true,"app_id":"cli_…","paired":true,
 "pairing_epoch":"<uuid>","watch_text_mode":"full","updated_at_ms":…}
```

The Broker reads it with `O_NOFOLLOW` (at most 4 KB, strict schema, duplicate keys rejected). It applies the record before every release and every lease:

- **Absent, unreadable, a link, or invalid:** nothing is leased or released, and work is held. The daemon exits instead of polling.
- **`active: false` or `paired: false`:** every outstanding observation becomes `expired_binding`.
- **Active and paired:** outstanding work of any other `recipient_scope = bot:<app_id>:<epoch>` is revoked. Two App IDs that share an epoch are two scopes, and leases cover exactly one full scope.
- **`watch_text_mode: metadata_only`:** outstanding full-text work is resolved locally. Text is dropped and a uniform digest item is written, with no model call.

The plugin rotates the pairing epoch when the App ID changes, and binds the message callback to the live authenticated transport. Its final generation check runs synchronously with the inbox `rename`.

## How a classification runs

1. Reconcile the binding record. Lease due observations of exactly the current `recipient_scope`.
2. Pack the largest lease-order prefix whose rendered `UNTRUSTED_OBSERVATION_ONLY` input fits **all three** limits without clipping any trigger text: 12,000 code points, 12,000 UTF-16 units and 24,576 UTF-8 bytes. The remainder is unleased untouched.
   - A group with no undecided trigger is settled with no launch.
   - Only a runnable group reserves a launch. Caps are rolling windows (the last 3,600 s and 86,400 s) stored in SQLite. When a cap is reached, the group is unleased with no attempt consumed, and the daemon sleeps until the exact next slot.
3. **Immediately before the launch**, recompute the fingerprint from scratch. If the fingerprint or the approval context differs, the group goes back to `held_health` and health turns red **before any content leaves**. The fingerprint covers:
   - the install snapshot: every DSH entry's path, mode, size, mtime, ctime, inode and link target, plus Node and its dylib closure;
   - the route (`baseURL`, model, effort);
   - the non-secret credential reference (Keychain service and account);
   - the generated Seatbelt policy;
   - the rubric;
   - the Broker's own code.
4. Create a per-run `0700` `run_root/{cwd,home,dsh,agents,tmp}`. Write `$DSH_HOME/profiles/triage/package.json` (`bundles: []`) plus `cordis.patch.yml` with the exact 12 rows. The rubric goes in through `personaPrefix`, and template syntax (`{{`, `{%`) is rejected. The child's `baseURL` is the same host and path with an `http:` scheme, so undici sends absolute-form requests to the forwarder (no `CONNECT`).
5. Start the forwarder, generate `triage.sbpl`, and run:
   `/usr/bin/sandbox-exec -f triage.sbpl <physical node> <dsh>/lib/bin.js --profile triage --json -`
   - The child gets an allowlisted environment only. No `NODE_OPTIONS`, `ALL_PROXY`, `NO_PROXY`, ambient keys or `ORCA_*` variables, and the key is the placeholder.
   - The child runs in a new session with `close_fds`. The observation is passed only on stdin. A pid record is written outside `run_root`.
   - Writing stdin, reading stdout and waiting share **one absolute 90 s deadline**. After it comes SIGTERM, then SIGKILL to the process group. stdout is capped at 256 KB, and stderr is length-counted only.
6. Validate the NDJSON stream against the pinned `dsh-headless` grammar:
   `session · status(turn_start,1) · status(step_start,1,1) · (thinking|text)* · status(step_end,1,1) · status(turn_end,1,completed) · final(sessionId, completed, text)`
   It also requires a non-blank `sessionId`, matched by `final`, and exit code 0. Each line is strict JSON (no duplicate keys, no NaN). Any `tool_call` or `tool_result` is a health failure.
7. Parse `final.text` as one bare JSON object. Validate it strictly: exactly one decision per expected `message_id`, `class` from the enum, `reason` at most 200 characters, `confidence` in [0, 1].
8. Decision, outbox (`held`) and `notified_revision` commit in one transaction fenced by `lease_token`. The transaction is refused unless every expected revision of the lease is settled. The child is reaped and `run_root` deleted in `finally`. A cleanup failure is surfaced as `cleanup_failed`.

These failure kinds turn health red and put the group back in `held_health`, with no fallback of any kind:

- `fingerprint_mismatch`, `keychain_unavailable`, `auth_rejected` (upstream 401/403), `policy_violation` (any forwarder denial);
- `tool_event`, `unexpected_steps`, `policy_denied`, `spawn_failed`;
- `dsh_version`, `rubric_invalid`, `composition_invalid`;
- `upstream_tls`, `upstream_address`, `cleanup_failed`.

Other failures retry after 60 s. Retries are counted **per observation**: only members that used 3 attempts become `failed`, each with a fixed, held DM.

## The trusted forwarder

The forwarder is a loopback TCP listener, started per run with an ephemeral port. It accepts one request shape:

- `POST http://<approved host><approved path>/v1/messages HTTP/1.1`;
- a `Host` header naming the approved host;
- a `Content-Length` JSON body of at most 256 KB;
- no `Transfer-Encoding`, `Expect` or `Upgrade`, and no duplicate headers.

The body must satisfy all of the following:

- no `tools`, `tool_choice` or `mcp_servers`;
- `model` equal to the approved model;
- `system` equal to the rubric;
- `output_config.effort` equal to the configured effort;
- exactly one user turn made of text blocks only.

The forwarder then resolves the upstream host itself and rejects the request if **any** resolved address is not globally routable. That excludes private, loopback, link-local, shared 100.64/10, documentation, NAT64, IPv4-mapped, multicast and reserved addresses. It opens TLS 1.2+ with certificate and hostname verification, forwards only allowlisted headers plus the injected `x-api-key`, and relays the response.

Each connection has an absolute deadline (headers within 10 s, the whole exchange within 120 s), and every upstream read is re-armed from it. A trickling client gets a definite 408. At most 4 connections run at once; the excess gets 503 `deny_busy`. `stop()` closes every live socket.

The audit ring holds at most 256 entries of the form `(decision, label, status, bytes_up, bytes_down)`. Labels are fixed: `approved` or `other`. Host, path and content are never recorded. Anything other than `allow` becomes a health failure for the run.

## Seatbelt policy, as verified on this Mac

Verified on macOS 27.0.1, Node 26.13.0 (Homebrew), DSH 0.2.2-rc.5 and `/usr/bin/sandbox-exec`, starting from `(deny default)`. Every grant below was required by a real run, and the grants were narrowed until the real tests failed:

| Grant | Why |
| --- | --- |
| `process-exec` on the physical node binary only (`(deny process-fork)` is explicit) | `sandbox-exec` execs it. Nothing else may exec |
| `file-read*` + `file-map-executable` on each non-system dylib in Node's closure **and every symlink hop** of its install name | dyld opens the install-name path. The closure comes from the Mach-O load commands, parsed in pure Python |
| `file-read*` + `file-map-executable` on `/usr/lib/dyld` (literal) and the cryptex dyld shared-cache subpaths only | System images come from the shared cache. The `/System/Library/{Frameworks,PrivateFrameworks}` trees are **not** granted |
| `file-read-metadata` on the ancestors of granted paths; `file-read-metadata file-read-data` on the literal `/` | dyld aborts (SIGABRT) without data access to `/` itself. No subpath of `/` is granted |
| `file-read*` + `file-write-data` on `/dev/null` | Node stdio setup |
| Named `sysctl-read` entries (`kern.ostype`, `kern.osrelease`, …) | `uname()` and CPU/memory info. Without them Node asserts in `GetOSInformation` |
| `file-read*` on the Homebrew OpenSSL `openssl.cnf` and `cert.pem` chain (literals) | Node aborts at startup without the OpenSSL config |
| `file-read*` (**not** executable) on the read-only DSH package | JS sources. The zero-tool composition maps no DSH file executable, so no native addon is granted (`NARB_DISABLE_NATIVE_CACHE=1` keeps the loader off the writable root) |
| `file-read*` + `file-write*` on the physical `run_root` only | Profile, `cordis.yml`, `.anonymous-user-id` |
| `(deny network-outbound)` followed by `(allow network-outbound (remote tcp "localhost:<forwarder port>"))`, plus `(deny network-bind network-inbound)` | TCP to the forwarder only. UDP (v4 and v6), IPv6, other loopback ports and direct remote addresses are denied |
| Final explicit denies | `~/.orca`, `~/.dsh`, `~/.dsh-tui`, `~/.lark-cli`, `~/.orca-lark-bot-bridge`, `~/.ssh`, `~/.claude`, `~/.codex`, `~/Library/Keychains`, the DB, inbox, staging, rejected, logs, `broker.json` and the rubric |

No `mach-lookup`, IPC or generic network grants are needed. The denial probe (`selftest` / `health-check`) runs Node itself under the same policy shape, with the configured installation, and expects these results:

- `EPERM` for:
  - an out-of-root read, the `~/.orca` listing, a DB read and an out-of-root write;
  - spawning `/bin/echo`;
  - another loopback port and a direct remote connection (to `192.0.2.1`, an RFC 5737 documentation address, so no real host is contacted even if the policy failed);
  - UDP and UDP6 to the forwarder port.
- `EPERM` or `ECONNREFUSED` for IPv6 loopback to the forwarder port (nothing listens there).
- The forwarder itself: allowed.

## Filesystem boundary

The root is validated **before any mutation**. The deepest existing ancestor is resolved to its physical path. Then it and every parent are compared by `(st_dev, st_ino)` against the protected trees, so case variants (APFS is case-insensitive) and aliases cannot slip past.

The tree is created parents first. Each component is `lstat`-checked: it must be a real directory owned by the user and is never followed through a link. The identities of the leaves are recorded at start.

A scan that finds a leaf swapped or linked touches nothing and backs off. Inbox entries are read with `O_NOFOLLOW` relative to the leaf's directory descriptor.

Per-entry failures are handled by kind:

- **Data failures** (bad name, not a regular file, over 64 KB, over the 16 KB producer limit, invalid UTF-8 or JSON, too deep, unencodable, invalid envelope): the entry is quarantined into `rejected/<leaf>/`, and the scan continues with the next entry.
- **Storage failures** (read errors, DB errors, a failed `COMMIT`): the file is kept and retried with a backoff of 1 s doubling to 300 s; the exponent is bounded. The connection is reopened after a failed transaction.

The stuck map is reconciled against the directory on every scan.

At start, under the instance lock, the Broker recovers orphans. It kills a leftover child only when that child's command line names its own `run_root`, then removes every abandoned run root and pid record.

## Practical adjustments to the design

- **Envelope field names.** The plugin envelope uses the design's exact r5/§1.4 names, `produced_at_ms` and `recipient_binding: {type: "bot_owner", app_id, pairing_epoch}`. `binding_key = bot:<epoch>` and `recipient_scope = bot:<app_id>:<epoch>` are derived from them as specified in §3.3.
- **Shared root.** The Broker root defaults to the plugin's `watchInboxDir` default, `~/Library/Application Support/orca-lark-events`. It is one tree with `staging/`, `inbox/`, `rejected/`, `logs/`, `run/` and `watch-binding.json`. The plugin applies the same physical-root and identity checks before creating its own `0700` leaves. It cleans only producer-owned names.
- **Forwarder instead of an opaque `CONNECT` proxy.** An opaque tunnel cannot see the request, so it could neither keep the key out of the sandbox nor enforce the no-tools rule. DSH accepts an `http:` `baseURL`, and undici then sends absolute-form requests to the proxy. The trusted forwarder terminates that plaintext hop on loopback and opens the real TLS connection itself.
- **Test-only constructor flags.** The tests rely on three constructor-only parameters, which cannot be set from `broker.json`:
  - a resolve map for the non-loopback test hostname;
  - permission to use a non-public mock address;
  - a CA file for the mock endpoint.
- **Loopback bypass.** A `baseURL` with an IP literal or `localhost` is rejected, because DSH bypasses proxies for loopback origins.
- **Stale IMs.** A trigger older than 25 days is `stale` on arrival and never creates an entity. This is strictly inside the 30-day dedupe horizon, so a replay after retention cannot become fresh work. The fresh triggers of a mixed batch proceed.
- **Retention while notifications are off.** Entities whose `needs_you`/`fyi` notification is `held` stay protected by the design's dependency rule (`notified` duty pending, outbox `held`). In the shadow pilot they are removed when `shadow-pilot.db` is deleted at the end of P0.1.
- **Health-check cost.** Each acceptance costs two model launches, a synthetic positive and a synthetic negative. They count against the same launch caps.

## Tests

```sh
/usr/bin/python3 -m unittest discover -s tools/lark-triage-broker -v
```

No network is needed. `RealSeatbeltDshTests` runs the real DSH under `/usr/bin/sandbox-exec`, through the real forwarder, against `mock_messages.py`. The mock is a TLS/SSE server for the non-loopback name `mock-messages.triage.test`, which the forwarder resolves to `127.0.0.1` under the test flag. It proves:

- the Seatbelt denials, including UDP and IPv6;
- that DSH talks only to the forwarder, and that the key never appears in the run root;
- a wire body with no `tools`, the exact `system` rubric, the exact model and `output_config.effort == "low"`;
- that a synthetic `tool_use` with a unique, test-owned marker executes nothing and is rejected;
- inbox → shadow DB decisions with the real classifier;
- the real health-check acceptance releasing held rows;
- one-deadline timeout reaping and `run_root` deletion.

The suite expects the pinned stack on this Mac and reports 0 skipped. `npm run verify` runs it last (`npm run test:broker`), so the full gate needs that stack too: macOS, Node and DSH 0.2.2-rc.5 at the default Homebrew paths.
