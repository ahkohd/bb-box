import { readFileSync } from "node:fs";
import { join } from "node:path";
import { joinScript, leaveScript, type Tailnet } from "../core/tailnet.ts";
import { quote } from "../transports/process.ts";
import type { CommandTransport } from "../transports/types.ts";
import { MAC_STREAM } from "./mac-stream.ts";
import { setupDir } from "./setup-dir.ts";
import { CUA_SHA256, CUA_VERSION } from "./tart/backend.ts";
import { qemuVideoSource } from "./tart/qemu-video.ts";

export const MAC_CUA_SOCKET = "~/Library/Caches/cua-driver/cua-driver.sock";
export const MAC_ZSHENV_MARKER = "# Added by bb-box: the login PATH, Homebrew and Node for SSH commands, which skip ~/.zprofile.";

export function macZshenvContent(): string {
  return readFileSync(join(setupDir(), "ssh-pool", "mac-home", ".zshenv"), "utf8");
}

export function macZshenvScript(zshenv: string = macZshenvContent()): string {
  return [
    "set -eu",
    'f="$HOME/.zshenv"',
    `if ! grep -qsxF ${quote(MAC_ZSHENV_MARKER)} "$f" 2>/dev/null; then`,
    `  { [ ! -s "$f" ] || { cat "$f"; printf '\\n'; }; printf '%s\\n' ${quote(zshenv.trimEnd())}; } > "$f.bb-box"`,
    '  mv -f "$f.bb-box" "$f"',
    '  chmod 644 "$f"',
    "fi",
  ].join("\n");
}

export async function prepareMacZshenv(
  command: Pick<CommandTransport, "run">,
  machineLabel: string,
  options: { readonly zshenvScript?: string; readonly signal?: AbortSignal } = {},
): Promise<void> {
  const prepared = await command.run(options.zshenvScript ?? macZshenvScript(), {
    timeoutMs: 30_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (prepared.exitCode !== 0) {
    throw new Error(`${machineLabel} did not get ~/.zshenv ready: ${prepared.stderr.trim().slice(-300) || `exit ${prepared.exitCode}`}`);
  }
}

const MAC_DESKTOP_BASE_CLIENTS = ["/usr/bin/osascript", MAC_STREAM] as const;
const MAC_SCREEN_CAPTURE_BASE_CLIENTS = [MAC_STREAM, "com.trycua.driver"] as const;
const MAC_DESKTOP_SERVICES = ["kTCCServiceScreenCapture", "kTCCServiceAccessibility", "kTCCServicePostEvent"] as const;

const CUA_ARCHIVE = `cua-driver-rs-${CUA_VERSION}-darwin-arm64`;
const CUA_APP = "/Applications/CuaDriver.app";
const CUA_AGENT = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.trycua.cua-driver</string>
<key>ProgramArguments</key><array><string>${CUA_APP}/Contents/MacOS/cua-driver</string><string>serve</string></array>
<key>EnvironmentVariables</key><dict>
<key>CUA_DRIVER_RS_TELEMETRY_ENABLED</key><string>false</string>
<key>CUA_DRIVER_RS_UPDATE_CHECK</key><string>false</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>`;

export interface MacDesktopScriptOptions {
  readonly writeTcc?: boolean;
  readonly extraClients?: readonly string[];
  readonly extraScreenCaptureClients?: readonly string[];
}

export function macDesktopScript(options: MacDesktopScriptOptions = {}): string {
  const writeTcc = options.writeTcc ?? true;
  const desktopClients = [...(options.extraClients ?? []), ...MAC_DESKTOP_BASE_CLIENTS];
  const screenCaptureClients = [...(options.extraScreenCaptureClients ?? []), ...MAC_SCREEN_CAPTURE_BASE_CLIENTS];
  const tccLines = writeTcc
    ? [
        'db="/Library/Application Support/com.apple.TCC/TCC.db"; now=$(date +%s)',
        ...desktopClients.flatMap((client) =>
          MAC_DESKTOP_SERVICES.map(
            (service) =>
              `sudo -n sqlite3 "$db" "DELETE FROM access WHERE service = '${service}' AND client = '${client}'; INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('${service}', '${client}', 1, 2, 4, 1, NULL, NULL, 0, 'UNUSED', NULL, 0, $now, NULL, NULL, 'UNUSED', $now);"`,
          ),
        ),
        'replayd="$HOME/Library/Group Containers/group.com.apple.replayd"; year=$(date -u +%Y)',
        'mkdir -p "$replayd" && chmod 700 "$replayd"',
        `{ printf '%s' '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>'; for client in ${screenCaptureClients.join(" ")}; do printf '%s' "<key>$client</key><dict><key>kScreenCaptureAlertableUsageCount</key><integer>1</integer><key>kScreenCaptureApprovalLastAlerted</key><date>$(date -u +%Y-%m-%dT%H:%M:%SZ)</date><key>kScreenCaptureApprovalLastUsed</key><date>$(date -u +%Y-%m-%dT%H:%M:%SZ)</date><key>kScreenCapturePrivacyHintDate</key><date>$((year + 5))-01-01T00:00:00Z</date><key>kScreenCapturePrivacyHintPolicy</key><integer>2592000</integer></dict>"; done; printf '%s\\n' '</dict></plist>'; } > "$replayd/ScreenCaptureApprovals.plist"`,
        'chmod 600 "$replayd/ScreenCaptureApprovals.plist"',
        "killall -u \"$(id -un)\" replayd 2>/dev/null || :",
      ]
    : [];
  return [
    "set -eu",
    'export PATH="$PATH:/opt/homebrew/bin"',
    'work=$(mktemp -d); trap \'rm -rf "$work"\' EXIT',
    'ffmpeg_install=; [ -x /opt/homebrew/bin/ffmpeg ] || { HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install --quiet ffmpeg >"$work/ffmpeg.log" 2>&1 & ffmpeg_install=$!; }',
    'cat > "$work/stream.swift"',
    'xcrun swiftc -O -swift-version 5 -o "$work/bb-box-stream" "$work/stream.swift" >"$work/build.log" 2>&1 || { tail -n 5 "$work/build.log" >&2; exit 1; }',
    `sudo -n mkdir -p ${"$(dirname " + MAC_STREAM + ")"}`,
    `sudo -n install -m 0755 "$work/bb-box-stream" ${MAC_STREAM}`,
    ...tccLines,
    "sudo -n pmset -a displaysleep 0 sleep 0 >/dev/null",
    "caffeinate -u -t 1",
    '[ -z "$ffmpeg_install" ] || wait "$ffmpeg_install" || { echo "Homebrew could not install ffmpeg, which box_record needs:" >&2; tail -n 3 "$work/ffmpeg.log" >&2; }',
  ].join("\n");
}

export interface MacCuaScriptOptions {
  readonly writeTcc?: boolean;
}

export function macCuaScript(options: MacCuaScriptOptions = {}): string {
  const writeTcc = options.writeTcc ?? true;
  const tccWriteLines = writeTcc
    ? [
        `requirement=$(codesign -d -r- ${CUA_APP} 2>&1 | sed -n 's/^designated => //p' | head -n 1)`,
        '[ -n "$requirement" ] || { echo "Cua Driver has no code requirement." >&2; exit 1; }',
        'printf \'%s\' "$requirement" | csreq -r- -b "$work/cua.csreq"',
        'csreq=$(xxd -p "$work/cua.csreq" | tr -d \'\\n\')',
        'db="/Library/Application Support/com.apple.TCC/TCC.db"; now=$(date +%s)',
        ...["kTCCServiceAccessibility", "kTCCServiceScreenCapture"].map(
          (service) =>
            `sudo -n sqlite3 "$db" "DELETE FROM access WHERE service = '${service}' AND client = 'com.trycua.driver'; INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity, flags, last_modified, pid, pid_version, boot_uuid, last_reminded) VALUES ('${service}', 'com.trycua.driver', 0, 2, 4, 1, X'$csreq', NULL, 0, 'UNUSED', NULL, 0, $now, NULL, NULL, 'UNUSED', $now);"`,
        ),
      ]
    : [];
  const permissionCheckLines = writeTcc
    ? [
        'permissions=$(cua-driver permissions status --json 2>&1) || { echo "Cua Driver did not say its permissions: $permissions" >&2; exit 1; }',
        'printf \'%s\' "$permissions" | grep -q \'"accessibility": *true\' && printf \'%s\' "$permissions" | grep -q \'"screen_recording": *true\' || { echo "Cua Driver lacks Accessibility or Screen Recording: $permissions" >&2; exit 1; }',
      ]
    : [];
  return [
    "set -eu",
    'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"',
    'work=$(mktemp -d); trap \'rm -rf "$work"\' EXIT',
    `curl -fsSL --retry 3 -o "$work/cua.tgz" "https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_VERSION}/${CUA_ARCHIVE}.tar.gz" || { echo "Could not download Cua Driver ${CUA_VERSION}." >&2; exit 1; }`,
    `echo "${CUA_SHA256}  $work/cua.tgz" | shasum -a 256 -c --quiet - >/dev/null 2>&1 || { echo "Cua Driver's archive does not match its pin." >&2; exit 1; }`,
    'tar -xzf "$work/cua.tgz" -C "$work"',
    'uid=$(id -u)',
    'if sudo -n launchctl print "gui/$uid/com.trycua.cua-driver" >/dev/null 2>&1; then',
    '  sudo -n launchctl bootout "gui/$uid/com.trycua.cua-driver" >/dev/null 2>&1 || :',
    '  j=0; while sudo -n launchctl print "gui/$uid/com.trycua.cua-driver" >/dev/null 2>&1 && [ "$j" -lt 20 ]; do j=$((j + 1)); sleep 0.25; done',
    'fi',
    'rm -f "$HOME/Library/Caches/cua-driver/cua-driver.sock"',
    `sudo -n rm -rf ${CUA_APP}`,
    `sudo -n cp -R "$work/${CUA_ARCHIVE}/CuaDriver.app" /Applications/`,
    "sudo -n mkdir -p /usr/local/bin",
    `sudo -n ln -sf ${CUA_APP}/Contents/MacOS/cua-driver /usr/local/bin/cua-driver`,
    "CUA_DRIVER_RS_TELEMETRY_ENABLED=false cua-driver telemetry disable >/dev/null 2>&1 || :",
    ...tccWriteLines,
    'agent="$HOME/Library/LaunchAgents/com.trycua.cua-driver.plist"',
    'mkdir -p "$HOME/Library/LaunchAgents"',
    `cat > "$agent" <<'PLIST'\n${CUA_AGENT}\nPLIST`,
    'sudo -n launchctl bootstrap "gui/$uid" "$agent"',
    'socket="$HOME/Library/Caches/cua-driver/cua-driver.sock"',
    'i=0; until [ -S "$socket" ]; do i=$((i + 1)); [ "$i" -lt 60 ] || { echo "Cua Driver did not listen at $socket within 30 s." >&2; exit 1; }; sleep 0.5; done',
    ...permissionCheckLines,
  ].join("\n");
}

export const MAC_CUA = macCuaScript({ writeTcc: true });

export const MAC_TAILSCALE = [
  "set -eu",
  'export PATH="$PATH:/opt/homebrew/bin"',
  "command -v tailscale >/dev/null || HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install --quiet tailscale >/dev/null",
  'pgrep -x tailscaled >/dev/null || sudo -n sh -c "mkdir -p /var/lib/tailscale; $(command -v tailscaled) --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscaled.socket >/var/log/tailscaled.log 2>&1 </dev/null &"',
  "for attempt in 1 2 3 4 5 6 7 8 9 10; do tailscale status >/dev/null 2>&1 && break; [ -S /var/run/tailscaled.socket ] && break; sleep 1; done",
].join("\n");

export function linuxTailscaleScript(arch: "amd64" | "arm64" = "amd64"): string {
  return [
    "set -eu",
    "if ! command -v tailscale >/dev/null; then",
    '  work=$(mktemp -d); trap \'rm -rf "$work"\' EXIT',
    `  tarball=$(curl -fsSL "https://pkgs.tailscale.com/stable/?mode=json" | sed -n 's/.*"${arch}": *"\\(tailscale_[^"]*_${arch}\\.tgz\\)".*/\\1/p' | head -n 1)`,
    `  [ -n "$tarball" ] || { echo "Tailscale's download page named no ${arch} build." >&2; exit 1; }`,
    '  curl -fsSL "https://pkgs.tailscale.com/stable/$tarball" | tar -xzf - -C "$work"',
    '  sudo -n install -m 0755 "$work"/tailscale_*/tailscale "$work"/tailscale_*/tailscaled /usr/local/bin/',
    "fi",
    "sudo -n mkdir -p /var/lib/tailscale /var/run/tailscale",
    'pgrep -x tailscaled >/dev/null || sudo -n sh -c "nohup tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock >/var/log/tailscaled.log 2>&1 </dev/null &"',
    "for attempt in 1 2 3 4 5 6 7 8 9 10; do [ -S /var/run/tailscale/tailscaled.sock ] && break; sleep 1; done",
  ].join("\n");
}

export async function prepareMacDesktop(
  command: Pick<CommandTransport, "run">,
  machineLabel: string,
  options: {
    readonly writeTcc?: boolean;
    readonly extraClients?: readonly string[];
    readonly extraScreenCaptureClients?: readonly string[];
    readonly desktopScript?: string;
    readonly streamSource?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> {
  const script =
    options.desktopScript ??
    macDesktopScript({
      ...(options.writeTcc !== undefined ? { writeTcc: options.writeTcc } : {}),
      ...(options.extraClients ? { extraClients: options.extraClients } : {}),
      ...(options.extraScreenCaptureClients ? { extraScreenCaptureClients: options.extraScreenCaptureClients } : {}),
    });
  const prepared = await command.run(script, {
    stdin: options.streamSource ?? qemuVideoSource(),
    timeoutMs: 300_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (prepared.exitCode !== 0) {
    throw new Error(`${machineLabel} did not get its desktop ready: ${prepared.stderr.trim().slice(-400) || `exit ${prepared.exitCode}`}`);
  }
}

export async function prepareMacComputerUse(
  command: Pick<CommandTransport, "run">,
  machineLabel: string,
  options: {
    readonly writeTcc?: boolean;
    readonly cuaScript?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> {
  const script = options.cuaScript ?? macCuaScript({ ...(options.writeTcc !== undefined ? { writeTcc: options.writeTcc } : {}) });
  const prepared = await command.run(script, {
    timeoutMs: 300_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (prepared.exitCode !== 0) {
    throw new Error(`${machineLabel} did not get Cua Driver ready: ${prepared.stderr.trim().slice(-400) || `exit ${prepared.exitCode}`}`);
  }
}

export async function joinGuestTailnet(
  command: Pick<CommandTransport, "run">,
  machineLabel: string,
  tailnet: Tailnet,
  options: {
    readonly hostname: string;
    readonly keyDescription: string;
    readonly prepareScript: string;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  const prepared = await command.run(options.prepareScript, {
    timeoutMs: 180_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (prepared.exitCode !== 0) {
    throw new Error(`Tailscale did not start on ${machineLabel}: ${prepared.stderr.trim().slice(-300) || `exit ${prepared.exitCode}`}`);
  }
  const key = await tailnet.mintKey({ description: options.keyDescription }, options.signal);
  const joined = await command.run(joinScript(options.hostname), {
    stdin: key.key,
    timeoutMs: 90_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (joined.exitCode !== 0) {
    throw new Error(`${machineLabel} did not join the tailnet: ${joined.stderr.trim().slice(-300) || `exit ${joined.exitCode}`}`);
  }
}

export async function leaveGuestTailnet(command: Pick<CommandTransport, "run">, signal?: AbortSignal): Promise<void> {
  await command.run(leaveScript(), { timeoutMs: 15_000, ...(signal ? { signal } : {}) }).catch(() => undefined);
}
