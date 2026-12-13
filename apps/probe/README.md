# Raw OCPP probe (MOCK-2)

`apps/probe` sends hand-written OCPP-J frames to a CSMS and runs a negative-scenario suite. It checks that the CSMS rejects bad input safely. It does not use `@pratvoltix/ocpp`: frames go out byte-for-byte as written, and replies are inspected without throwing, so broken replies show up in the report.

## Target and credentials

| Option | Meaning |
| --- | --- |
| `--url` | CSMS WebSocket base URL, e.g. `ws://localhost:8080/ocpp`. Defaults to `$PROBE_CSMS_URL`. The charger id is appended as the last path segment, or substituted for `{chargerId}` / `{stationId}`. |
| `--charger-id` | Charge point identity. |
| `--subprotocol` | `ocpp1.6` (default) or `ocpp2.0.1`. |

Basic auth (Security Profile 1/2) comes only from the environment:

- `PROBE_BASIC_AUTH_PASSWORD` turns it on.
- `PROBE_BASIC_AUTH_USER` sets the username. It defaults to the charger id.

The probe never prints credentials. It reports only `auth=basic` or `auth=none`. A URL with `user:pass@` is refused, because the shell and the process list have already seen it.

## `send`: frames from a file or stdin

```bash
pnpm probe -- send --url ws://localhost:8080/ocpp --charger-id CP001 \
  --file apps/probe/examples/ocpp16-basic.frames

printf '[2,"1","Heartbeat",{}]\n' | pnpm probe -- send --url ws://localhost:8080/ocpp --charger-id CP001
```

- Put one frame on each line. Each line is sent verbatim, including malformed JSON.
- Blank lines and lines starting with `#` are skipped. A CRLF line ending loses only its CR.
- Without `--file`, or with `--file -`, the probe reads stdin as lines arrive, so you can type frames by hand.
- `--delay-ms` sets the pause between frames. `--linger-ms` (default 3000) sets how long to keep listening after the last frame.

Every sent frame, received frame and connection event is printed with an ISO timestamp:

```text
2026-12-13T04:37:41.181Z >> [2,"hb-1","Heartbeat",{}]
2026-12-13T04:37:41.184Z << [3,"hb-1",{"currentTime":"2026-12-13T04:37:41.184Z"}]
2026-12-13T04:37:42.689Z -- closed code=1000
```

## `suite`: negative scenarios

```bash
pnpm probe -- list
pnpm probe -- suite --url ws://localhost:8080/ocpp --charger-id CP001 \
  --known-gaps apps/probe/known-gaps/lab-api.json --report /tmp/probe-report.json
```

| Scenario | Expected CSMS behaviour |
| --- | --- |
| `handshake-missing-subprotocol` | Handshake refused: a non-101 response, or a 101 without `Sec-WebSocket-Protocol` followed by an immediate close. |
| `handshake-wrong-subprotocol` | Same as above, when only `ocpp0.1-bogus` is offered. |
| `call-before-boot` | A Heartbeat before BootNotification gets a CALLERROR or a close, not a CALLRESULT. |
| `malformed-json` | CALLERROR `FormationViolation` / `FormatViolation` / `RpcFrameworkError` / `ProtocolError`, or no reply. |
| `wrong-message-type-id` | Same as malformed JSON, plus `MessageTypeNotSupported` / `NotSupported`. |
| `unknown-action` | CALLERROR `NotImplemented`. |
| `missing-required-field` | CALLERROR `FormationViolation` / `FormatViolation` / `OccurenceConstraintViolation` / `OccurrenceConstraintViolation` / `ProtocolError`. |
| `wrong-field-type` | CALLERROR `TypeConstraintViolation`. |
| `duplicate-message-id` | A reused unique id still gets a CALLRESULT or a CALLERROR (the CSMS does not hang). |
| `callresult-unknown-id` | Ignored: no reply. |
| `oversized-frame` | A 2 MiB DataTransfer (`--oversized-bytes`) is rejected with a close (1009 preferred) or a CALLERROR. |

How the suite checks results:

- Each scenario prints its expected and actual results. `--verbose` adds the timestamped frame transcript. `--report` writes everything as JSON.
- After every recoverable scenario (malformed JSON through CALLRESULT-for-unknown-id), a Heartbeat on the same socket must still get a CALLRESULT. Otherwise the scenario fails.
- The CSMS health endpoint (`--health-url`, default `http(s)://<csms-host>/health`) is checked before and after the run. A JSON body with a `status` field must read `ok` / `UP` / `healthy` / `pass`.
- `--only a,b` runs a subset. `--reply-timeout-ms` (default 5000) and `--quiet-window-ms` (default 2000) tune the waits.

### Known gaps

Known deviations go in a JSON file passed with `--known-gaps`. They are never silently skipped:

```json
{ "gaps": [{ "scenario": "oversized-frame", "reason": "no maxPayload on the gateway", "ticket": "PRAT-123" }] }
```

| Verdict | Meaning |
| --- | --- |
| `PASS` | Matched. |
| `FAIL` | Mismatch. |
| `XFAIL` | Listed gap, still failing. Allowed. |
| `XPASS` | Listed gap, now passing. Fails the run, so the stale entry gets removed. |

An unknown scenario id or a duplicate entry in the file is an error. `known-gaps/lab-api.json` lists the measured gaps of this repo's lab CSMS (`apps/api`).

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Every scenario matched or is a listed gap, and the CSMS is healthy afterwards. |
| 1 | Any `FAIL` or `XPASS`, or the CSMS is unhealthy after the run. For `send`, the connection failed or was closed before all frames were sent. |
| 2 | Bad arguments, bad known-gaps file, or the CSMS was unhealthy before the run (no scenarios run). |

## Tests

```bash
pnpm --filter @pratvoltix/probe test
```

The unit tests cover:

- frame parsing and inspection
- URL and credential handling, including that credentials are never printed
- argument parsing, known gaps, verdicts and exit codes
- the full suite over a real socket against an in-process strict and lax fake CSMS

Root `pnpm test` (which CI runs) includes them.
