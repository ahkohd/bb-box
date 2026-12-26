# 154: Server join faults retry without blaming the box, and image spares back off by fault

Status: accepted, 26 December 2026. Extends [032](032-spare-boxes-are-enrolled-ahead.md), [049](049-a-project-image-is-a-script-on-the-standard-image-and-images-are-rebuilt-when-stale.md) and [153](153-bb-box-releases-a-joining-machine-only-when-a-person-removed-it.md).

## Context

In 0.5.2, a failed HTTP request from BB Box itself to BB's server during a join ended in `fetch failed`, which `src/core/join-tries.ts` did not recognise. A thread's box stayed ready outside BB with no retry, and a spare of a project image was treated as failed and blocked spares of that build for 24 hours.

Probing BB 0.52.0 with a TCP proxy between BB Box and BB's server showed:

- Refused requests arrive as `Error("Cannot connect to BB server...")` whose cause is `TypeError("fetch failed")` and whose leaf cause is `Error` with `code: "ECONNREFUSED"`.
- Reset requests arrive as `TypeError("fetch failed")` with cause `ECONNRESET` (TCP RST) or `SocketError` with `code: "UND_ERR_SOCKET"` (early TCP FIN).
- A dual-stack connect blocked over 250 ms on the event loop arrives on Node 24.21.0 as `TypeError("fetch failed")` whose cause is an `AggregateError` with an empty message, `code: "ETIMEDOUT"`, and inner `errors` carrying `ETIMEDOUT` and `ENETUNREACH`.
- Stalled requests end by themselves after 75 s with `BbRequestTimeoutError`.
- `hosts.experimental_create` with the same launch key is idempotent for both the `bb-box` provider and the `manual` provider (Windows): when the first request reaches BB and its response is lost, a second call with the same key returns the same host while it is `creating` or `active`, and rejects with HTTP 409 `machine_provider_rejected` while it is `removing`.
- `experimental_machines.bootstrap` runs in-process inside BB's server and makes no `fetch` requests from the plugin process.

Separately, any spare failure for a project image wrote `{ ref, at }` to `spares/image-failed/...` and blocked that build for 24 hours, whether the fault was capacity, a join failure, a guest stopped outside BB Box, or a broken image build. `keepSpares` could also release a spare in the gap between a failed try writing `enrol.state = "failed"` and `#afterTry` planning the next try. The doctor always reported that the spare "failed to start" and pointed at `bb box list --all`, after the failed spare record was already gone.

Finally, Docker's `#ready` shared one deadline computed before `place`, `network`, `create`, `start` and any second GPU card attempt. When those steps were slow, `#ready` could be left with 1 second and mark a healthy container as failed.

## Decision

### Joins and BB server faults

- Classify a failed request BB Box itself makes to BB's server as its own join problem, `"server"`, from the error object at the catch site of a BB SDK request (the wrapped `"Cannot connect to BB server"` error with `ECONNREFUSED` in its cause chain, `TypeError("fetch failed")` with `ECONNRESET`, `SocketError` `UND_ERR_SOCKET` or an `AggregateError` with `ETIMEDOUT` and inner connect errors, `BbRequestTimeoutError`, or `#statusGet`'s own `StatusRequestTimeoutError`). Never classify a caller's generic `TimeoutError`, an abort from the plugin stopping, a `BbHttpError` (which is an HTTP answer from BB), or any error from `bootstrap` (which runs in-process and represents the box) as `"server"`. Turn a server failure into one plain sentence naming BB Box's own request to BB's server with the cause's code and message, and log the full cause chain including each inner error of an `AggregateError` with its code.
- Never blame the box's network, DNS or backend for `"server"` in box rows, the box page, give-up messages or doctor output, regardless of the backend verdict. `reachesBb("server")` is false, so `"server"` never counts as "none can reach" and never sets `setup`.
- Match legacy 0.5.2 records of the exact anchored form `Enrolling ... failed: fetch failed` as `"server"` so the sweep plans tries for them without matching command output from inside a box. Match the server sentence itself even at the start or inside a longer string before box patterns, so codes inside its brackets are never read as the box's.
- In `#create`, retry server request failures with the same key inside the existing retry loop for both the `bb-box` and `manual` providers before failing the try into the standard 30 s, 2 min, 10 min, 30 min join schedule. Without a time cap, 6 stalled `experimental_create` calls at BB's 75 s timeout plus 5 waits of 6 s would take 6 x 75 s + 5 x 6 s = 480 s (8 min), passing the 5-minute join limit (`#timeoutMs`, 300 s). `#create` therefore checks `now + providerRetryMs >= deadline` before waiting to ask again: when every create stalls for the full 75 s, at most 4 attempts run (starting at 0 s, 81 s, 162 s and 243 s), taking 318 s (5 min 18 s); the real upper bound is just under 375 s (6 min 15 s), when an earlier failure finishes just before 294 s, waits 6 s to start the last attempt just before 300 s, and that last attempt stalls for 75 s.
- In `#follow`, give each status poll its own 30 s limit via `abortable` (`StatusRequestTimeoutError`). Once `hostId` is known, silence from BB never ends the try: keep `enrol` as `"enrolling"` with `hostId`, log once per run of failures with the cause chain, record `bbSilentSince` on `enrol` after more than 60 s of silence (and clear it at the next answer) so rows, the box page, `box_status` and the doctor show that BB Box has had no answer from BB since that time and asks on without affecting `identityState`, claims, removal rules or retries, log once past the deadline that BB still does not answer and BB Box keeps the machine and asks on, and poll on until BB answers, the box goes, the machine is removed, or the plugin stops. When BB answers again, extend the join deadline to the later of the current deadline and `silenceEnded + #variablesWaitMs` (30 s), and count the 30 s daemon-connection wait after `"bootstrapped"` and after `waitsEnded` from the end of the last silence, so the first non-connected answer cannot fail the join at once. Keep `"not found"` on its existing path. Keeping `enrol` as `"enrolling"` with `hostId` preserves decision 153 and lets spares with threads running on their machine be adopted once BB answers.
- In `#tryAgain`, when looking up a known machine in BB hits BB silence, log the cause and move `joinTries.next` on by `RETIRE_AGAIN_MS` with its alarm; never add to `failed` and never reach give-up. Failed creates with no known machine keep the 5 tries and the standard waits.

### Image spare backoff and doctor

- Replace `spares/image-failed/...` with a typed record holding `ref`, `at`, `until`, `inARow`, `boxName`, `error`, `stage` (`"start"`, `"join"` or `"after-ready"`) and `fault` (`"host"`, `"build"`, `"join"`, `"not-the-build"` or `"unknown"`). Ignore legacy 0.5.2 `{ ref, at }` records so those builds retry at once.
- Classify start faults in `#acquire`'s catch while the error object still exists, keeping the core free of provider names by adding `GuestStartExitedError` and `isBackendUnreachable` in `src/backends/types.ts`.
- Back off by fault using a ladder of 5 min, 15 min, 1 h and 4 h, then the cap:
  - Immediate `acquire` refusal with `no_capacity` (`BoxError` with `code: "no_capacity"` before recording a box), hand release, or replacement for size, settings, lease or a new build: no wait. Other `BoxError` refusals from `acquire` wait on the 24 h ladder with fault `"unknown"`.
  - `no_capacity` after the box was recorded, or an unreachable backend or transport: stage `"start"`, fault `"host"`, ladder capped at 4 h.
  - Container main process exiting on start (`exited`, `dead`, or `restarting` with a known exit code, re-inspecting up to 3 s when `docker exec` fails on a container with `RestartCount > 0`) with a known exit code other than 0, 137 or 143: stage `"start"`, fault `"build"`, 24 h at once.
  - Any other start error (including null exit code, exit code 0 when a box's main process traps SIGTERM, 137 or 143, `paused`/`created`/`removing` container states, SSH timeout, ready timeout or wrong build): stage `"start"`, fault `"unknown"`, ladder capped at 24 h.
  - Join giving up on a network or server problem: stage `"join"`, fault `"join"`, ladder capped at 4 h; any other join failure: stage `"join"`, fault `"unknown"`, ladder capped at 24 h.
  - Ready spare whose guest went or stopped unexpectedly: stage `"after-ready"`, fault `"not-the-build"`, ladder capped at 4 h.
- Count failures as consecutive when they share `ref` and happen within 24 h of the previous wait's end. Delete the record when a spare of that build is claimed, and try a new build ref at once.
- Close the `keepSpares` gap by treating a ready spare as still joining while `tryingToJoin(spare.id)` is true. `#claimable` still requires `enrolled`, so no thread claims a spare whose join is still running or waiting.
- Report the exact stage, box name, real error and next try time in `imageSpareChecks`. Say "did not start" only for stage `"start"`, blame the build only for fault `"build"`, and do not point at `bb box list --all`.

### Docker ready check

- Pass `readyTimeoutMs` (60 s by default) directly into Docker's `#ready` at every call site (`acquire`, `start`, `startForForkCheck`, `armFork` and `images.box`) so `#ready` always gets its full time limit from when it starts.
- Worst-case acquire step limits for one `create` (120 s), one `start` (120 s) and one `ready` check (60 s) per card change from 241 s single-card / 482 s two-card (with `#ready` starved to 1 s after a 120 s `create` and 120 s `start`) to 300 s single-card / 600 s two-card (330 s / 660 s including the 30 s `docker exec` margin). A repeated `create` (such as a `create` retry) adds up to 120 s.

## Consequences

- Transient BB server hiccups during a join no longer leave thread boxes stranded or block healthy project image builds for 24 hours.
- Operators see the real failure stage, spare name and error in `bb box doctor` even after the failed spare record is cleaned up.
- Slow Docker container creates or starts no longer starve the ready check, at the cost of allowing up to 59 s more per card attempt in the worst case.
