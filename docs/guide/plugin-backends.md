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

You can add more than one `plugin` backend with `--id`, as long as each points to its own provider plugin ID (two backends cannot share one `plugin-id`, because each backend sweeps the inventory that `bbBox.v1.list` returns):

```sh
bb box backend add plugin --id farm-b --field plugin-id=second-provider --field wait-limit-seconds=900
```

Its ID is `plugin:farm-b`. You can also keep a backend for specific BB projects with `--projects` or require explicit placement with `--only-when-named`.

## Queues, leases and SSH certificates

- **Queues.** Acquiring a box requests a ticket and polls the provider at least every 30 seconds. If the queue does not supply a machine before `wait-limit-seconds` passes, BB Box cancels the ticket (and releases any machine delivered late) and refuses the acquire. People see the waited time, the last queue position (`ahead`) and the last provider note; agents see the waited time and `ahead` only.
- **Leases.** While a thread keeps a box, a per-box timer in BB Box extends its lease through `bbBox.v1.extend` before `until` (leases are at least 30 minutes). `box_status` shows the new `until` after an extension. When an extension is refused or the lease reaches `maxMinutes`, BB Box tells the box's thread when it ends. If the provider no longer lists a box's machine, BB Box marks the box gone with the reason "Its provider no longer lists this machine."
- **SSH certificates and jump hosts.** BB Box reads the provider's preferred `keyTypes` from `bbBox.v1.describe` and makes the backend's key of the first type it supports (`ssh-ed25519` or 3072-bit `ssh-rsa`). BB Box keeps the private key and sends only the OpenSSH public key line without a comment. On both the jump hop and the machine hop, BB Box sets `IdentitiesOnly yes`, `IdentityAgent none`, `PreferredAuthentications publickey` and `CertificateFile`, leaves `KexAlgorithms` at OpenSSH's defaults (including post-quantum key exchanges), refuses hosts containing `%`, and accepts both ed25519 and RSA certificates and host keys. BB Box shares one SSH connection per box, renews certificates (which must be valid for at least 10 minutes from when sent, or until `machine.until` when sooner, with a 60-second allowance for transit and clock skew so 9 minutes is accepted on arrival; BB Box never logs in with a certificate past its `until` or a lease that ended after an unextended end) through `bbBox.v1.renew` by `certificate.until` when a third of their life remains and at least 5 minutes before they end (skipping renewal once a certificate already runs to `machine.until` until `extend` moves `until` forward, refusing a reply for another `ref`, retiring old masters without dropping active sessions and removing replaced certificate and `known_hosts` files), and makes no login for a box for 60 seconds after a pre-session login refusal including an empty-stderr account-stage refusal (doubling up to 15 minutes, kept per box, reset by a renewed certificate). Host keys and `@cert-authority` lines are checked strictly; a jump host with neither pins the first host key seen by provider, host and port across restarts and rebuilds and refuses any different key later.
- **Reaching BB.** A box becomes a BB machine by reaching BB's server from inside the machine. When BB Box's [Tailscale tailnet](tailnet.md) is on, BB Box installs Tailscale in the machine when missing and joins it to the tailnet, so the machine needs outbound internet access only. When the tailnet is off and the machine cannot reach BB's server URL, commands and file copies still work without becoming a BB machine. There is no reverse forward over SSH in version 1.

## macOS desktops and permissions

On a `macos-desktop` box, BB Box sets up its desktop stream helper (`bb-box-stream`), Cua Driver and power settings over SSH.

- When the provider declares `grants: "tcc"` (System Integrity Protection off), BB Box writes the required macOS permission rows and allows `box_grant`.
- When the provider declares `grants: "none"` (System Integrity Protection on), BB Box skips permission writes and refuses `box_grant` with a factual reason. The desktop still works, and computer use then needs a person to approve the macOS prompts once per box.

## What version 1 leaves out

Provider plugin backends in contract version 1 do not support snapshots, forks, resize, stop and start, images built by BB Box, Linux desktops, Windows, or device boxes.
