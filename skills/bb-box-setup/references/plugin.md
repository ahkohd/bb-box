# Provider plugin backends

A `plugin` backend delegates box lifecycle to another installed BB plugin
that implements bb-box's provider plugin contract v1 (`bbBox.v1.*`). The
guide is `docs/guide/plugin-backends.md`, and the contract is in
`docs/reference/provider-plugin-contract.md`.

Ask the person for the provider plugin's BB ID (as `bb plugin list` shows
it) and whether they want a queue wait limit other than the default 600
seconds.

```sh
bb box backend add plugin --field plugin-id=<provider-plugin-id>
```

- Several `plugin` backends are allowed for distinct provider plugins: add
  another with `--id <name>` and its own `plugin-id`, which gives it the ID
  `plugin:<name>`. Two backends cannot share one `plugin-id`.
- Kinds (`linux`, `linux-arm64`, `macos`, `macos-desktop`), sizes and
  preferred SSH `keyTypes` (`ssh-ed25519` or 3072-bit `ssh-rsa`) come
  from the provider plugin's `bbBox.v1.describe` RPC. Use `--field kinds=...`
  to offer only a subset.
- When BB Box's tailnet is on, plugin boxes install Tailscale when missing
  and join the tailnet so they can enrol with outbound internet access only.
- Queue `note` text is shown to people only; agents see `ahead` and how long
  the ticket has waited.
- Leases are at least 30 minutes (`maxMinutes`, when given, must be at least
  30). Certificates must be valid for at least 10 minutes from when sent.
- `bbBox.v1.cancel` and `bbBox.v1.release` must answer exactly `{}`.
- `bb box doctor` checks that the provider plugin is installed and running,
  checks contract version 1, and shows the provider plugin's own `doctor`
  checks beneath.
- On `macos-desktop` boxes where the provider declares `grants: "none"`,
  `box_grant` refuses and computer use requires a person to approve the
  macOS permission prompts once per box.
- Prove the setup with `bb box acquire <kind> --on plugin`, run a command,
  and release the box.
