# Provider plugin backends

A provider plugin backend gets boxes from another installed BB plugin through bb-box's RPC contract.

Use this backend type when your machines come from a separate BB plugin, such as a provider that hands out VMs from a queue and logs in with short-lived SSH certificates through a jump host. The exact RPC contract is in [the provider plugin contract reference](../reference/provider-plugin-contract.md), and the design is in [decision 138](../decisions/138-a-backend-can-come-from-another-plugin.md).

## Before you start

You need:

- a provider plugin installed and running in BB that implements `bbBox.v1.*`
- a way for the provider's machines to reach BB's server if you want boxes to enrol as BB machines: either BB's machine access URL or [a Tailscale tailnet](tailnet.md)

## Set it up

### 1. Install and enable the provider plugin

Install your provider plugin in BB and confirm it is running with `bb plugin list`.

### 2. Add the backend to BB Box

From the command line:

```sh
bb box backend add plugin --field plugin-id=my-provider
```

Or in BB Box's settings:

1. Select **Add backend**, then **Provider plugin**.
2. Enter the provider plugin's BB ID in **Provider plugin** (`plugin-id`).
3. Optionally set **Queue wait limit (seconds)** (`wait-limit-seconds`), which defaults to 600 seconds.
4. Select **Check**, then **Save and turn on**.

BB Box calls `bbBox.v1.describe` to learn the provider's display label, the kinds and sizes it offers (`linux`, `linux-arm64`, `macos`, `macos-desktop`), and whether its macOS guests allow TCC permission writes.

To restrict which kinds the backend offers, set `--field kinds=linux,macos` or choose them on the backend's settings page. Warm boxes and spares default to 0.

### 3. Check it works

```sh
bb box doctor
```

The doctor checks that the configured provider plugin is installed and running, checks that `bbBox.v1.describe` answers with contract version 1, and shows the provider plugin's own `bbBox.v1.doctor` checks beneath.

## Several provider plugins

You can add more than one `plugin` backend, each pointing to its own provider plugin, with `--id`:

```sh
bb box backend add plugin --id farm-b --field plugin-id=second-provider --field wait-limit-seconds=900
```

Its ID is `plugin:farm-b`. You can also keep a backend for specific BB projects with `--projects` or require explicit placement with `--only-when-named`.

## Queues, leases and SSH certificates

- **Queues.** Acquiring a box requests a ticket and polls the provider at least every 30 seconds. If the queue does not supply a machine before `wait-limit-seconds` passes, BB Box cancels the ticket and refuses the acquire with the waited time, the last queue position (`ahead`) and the last provider note.
- **Leases.** While a thread keeps a box, BB Box's upkeep extends its lease through `bbBox.v1.extend` before `until`. If the provider no longer lists a box's machine, BB Box marks the box gone with the reason "Its provider no longer lists this machine."
- **SSH certificates and jump hosts.** BB Box keeps its SSH private key and sends only its OpenSSH public key line without a comment. When the provider returns a short-lived OpenSSH user certificate, BB Box offers it to both the jump host and the machine and renews it through `bbBox.v1.renew` when a third of its life remains and at least 5 minutes before it ends. Host keys and `@cert-authority` lines are checked strictly; a jump host with neither keeps the first host key seen for that host and port and refuses any different key later.

## macOS desktops and permissions

On a `macos-desktop` box, BB Box sets up its desktop stream helper (`bb-box-stream`), Cua Driver and power settings over SSH.

- When the provider declares `grants: "tcc"` (System Integrity Protection off), BB Box writes the required macOS permission rows and allows `box_grant`.
- When the provider declares `grants: "none"` (System Integrity Protection on), BB Box skips permission writes and refuses `box_grant` with a factual reason. The desktop still works, and computer use then needs a person to approve the macOS prompts once per box.

## What version 1 leaves out

Provider plugin backends in contract version 1 do not support snapshots, forks, resize, stop and start, images built by BB Box, Linux desktops, Windows, or device boxes.
