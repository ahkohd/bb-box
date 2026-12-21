# 138: A backend can come from another plugin

Status: accepted, 21 December 2026.

## Context

bb-box's core is provider-agnostic ([001](001-provider-agnostic-core.md)) and the repository is publishable at all times ([010](010-publishable-by-default.md)). Some organisations run internal or specialised machine providers, such as a provider that hands out VMs from a queue and logs in with short-lived SSH certificates through a jump host. Putting those providers into bb-box would couple bb-box to private APIs, authentication flows and deployment details that do not belong in the public plugin.

BB already allows one loaded plugin to call another plugin's `bb.rpc` handlers through `bb.sdk.plugins.callRpc`, with server-verified caller identity (`experimental_caller`) and a 75-second per-call timeout.

## Decision

bb-box adds a `plugin` backend driver (`src/backends/plugin/`) that delegates machine lifecycle to another installed BB plugin through version 1 of the provider plugin RPC contract (`bbBox.v1.*`), documented in [the provider plugin contract reference](../reference/provider-plugin-contract.md).

- **Configuration and multiple backends.** Several `plugin` backends may be configured (`plugin`, `plugin:<name>`). Each takes a `plugin-id` (the provider plugin's BB ID), an optional `wait-limit-seconds` (default 600), and the usual `kinds` field. Offered kinds and sizes come from `bbBox.v1.describe`. Warm boxes and spares default to 0.
- **Core boundary.** bb-box's core never names a provider plugin or calls BB's plugin RPC directly. The RPC port reaches the backend through `BackendContext.plugins`, so tests and conformance runs can inject a fake provider.
- **Non-blocking lifecycle.** Because BB ends an RPC call after 75 seconds, `acquire` returns a queue ticket and bb-box polls `bbBox.v1.poll` at least every 30 seconds inside the configured wait limit. bb-box records a UUID `requestId` before calling `acquire`, re-acquires with the same `requestId` when `poll` returns `unknown` (such as after a provider restart), and cancels the ticket when the wait limit passes or an acquire stops. Upkeep extends leases with `bbBox.v1.extend` before `until`, renews short-lived SSH user certificates with `bbBox.v1.renew` when a third of their life remains and at least 5 minutes before expiry, and sweeps unrecorded machines from `bbBox.v1.list` only after a 10-minute grace. A box whose `ref` is no longer listed is marked gone with the reason `"Its provider no longer lists this machine."`.
- **Trust model.** bb-box calls only the configured `plugin-id`. A provider plugin must accept calls only when `experimental_caller` is `{ kind: "plugin", pluginId: "bb-box" }` and refuse all other callers. bb-box strictly validates every RPC answer against the contract schemas, rejecting wrong types, out-of-range values, and strings that could alter an SSH configuration or `known_hosts` entry (line breaks, control characters, quotes, backslashes, `#`, leading dashes in hosts, or spaces where disallowed). bb-box never executes any command or script sent by the provider; answers are used strictly as SSH connection settings, host keys or `@cert-authority` lines, OpenSSH user certificates, timestamps, and plain text. bb-box keeps its SSH private key and sends only the OpenSSH public key line without comment.
- **SSH transport and macOS guests.** `src/transports/ssh.ts` adds OpenSSH user certificates (`CertificateFile` and certificate algorithms), automatic renewal before expiry, and jump hosts with pinned keys, host CAs (`@cert-authority`), or first-key-accepted (`accept-new`) when a jump host supplies neither, while keeping existing backends' generated SSH options byte-identical. macOS guest setup (desktop stream helper, Cua Driver, power settings, optional TCC rows, and tailnet join) lives in a shared module (`src/backends/mac-guest.ts`) used by both Namespace and `plugin` backends. When a provider declares `grants: "none"`, bb-box skips TCC writes, refuses `box_grant` with a factual reason, and keeps the macOS desktop working.
- **What version 1 leaves out.** Snapshots, forks, resize, stop and start, images built by bb-box, Linux desktops, Windows, and devices.

## Consequences

Any private or third-party machine provider can be shipped as a separate BB plugin with no changes to bb-box. Providers inherit bb-box's command transport, enrolment, desktop streaming, computer use, sweep, and doctor UI automatically while keeping a narrow, schema-checked trust boundary. Features omitted in version 1 can be added in a future contract version without breaking version 1 providers.
