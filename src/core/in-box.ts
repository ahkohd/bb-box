// Everything bb-box runs inside a box, written once per guest OS: POSIX sh
// for Linux and macOS, PowerShell for Windows. Backends never run these; the
// core sends them through the box's command transport.

import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { DESKTOP_EXITS, NO_DETACH, PRELUDE, PRUNE_STAGED, STAGE_STALL_MS, STAGED_PRUNE_MINUTES, copyStdinToFile, desktopScript, scriptText } from "../transports/powershell.ts";
import { LOADS_ENV } from "../transports/process.ts";
import { DEFAULT_MAX_OUTPUT_BYTES, type GuestOs } from "../transports/types.ts";
import { AWK_DAEMON_MATCHER } from "./daemon-match.ts";
import { ACCESS_LOADED_VAR, HOLDER_MARK, HOLDER_MARK_VALUE } from "./holder-mark.ts";
import { WINDOWS_ACCESS_SETUP, windowsAccessCheck, windowsAccessLoader } from "./windows-access.ts";

export { DESKTOP_EXITS };

/**
 * The thread's environment for commands in the box, relative to the box
 * user's home. bb-box writes it, readable by the box user only, before every
 * command it runs, which loads the same text. An enrolled box's ~/.bashrc, or ~/.zshenv
 * on macOS, sources it too, so the thread's own SSH commands get it, but not
 * in the shells of bb-box's own commands, which start with LOADS_ENV.
 */
export function envFile(os: GuestOs): string {
  return os === "windows" ? ".config/bb-box/env.ps1" : ".config/bb-box/env";
}

/**
 * Where commands in a box take the thread's access from: the named
 * variables of a live process below one that runs a program whose path
 * holds `parent`, with \ read as / on Windows (#560). In a box that is a BB machine, that is BB's daemon, whose
 * workers carry BB's machine variables, GH_TOKEN and the user's git
 * identity. A project's variables are only in the agent a worker starts for
 * a thread of the project on the box, a level further down (#109). Only the
 * program's path counts, not the rest of its command line: commands bb-box
 * runs carry the env file, and with it `parent`, on theirs.
 */
export interface AccessProject {
  readonly id: string;
  readonly names: readonly string[];
}

export interface Access {
  readonly names: readonly string[];
  readonly allOf?: readonly (readonly string[])[];
  readonly project?: AccessProject;
  readonly parent: string;
  /**
   * Of `names`, those a box's commands must have before it counts as having
   * the thread's access, such as GH_TOKEN, which git needs. BB can give a
   * new machine some variables before others. Any name counts when
   * undefined; when empty, BB gives none, so nothing is waited for.
   */
  readonly required?: readonly string[];
  readonly known?: boolean;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROJECT_ID = /^[A-Za-z0-9._:-]+$/;

function sh(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function ps(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/**
 * A macOS box's pasteboard as UTF-8 text: `read` prints it, `write` sets it
 * from stdin (#464). Run in the box user's desktop session, whose pasteboard
 * the desktop shows. pbcopy and pbpaste take their encoding from the locale,
 * which a command through `launchctl asuser` lacks.
 */
export const MAC_CLIPBOARD = {
  read: "LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 exec pbpaste",
  write: "LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 exec pbcopy",
} as const;

/**
 * A Windows box's clipboard as UTF-8 text, as MAC_CLIPBOARD is a Mac's (#461): PowerShell 7's Get-Clipboard and
 * Set-Clipboard, run in the box user's desktop session (039), whose clipboard the desktop shows; a command over SSH
 * has a window station, and a clipboard, of its own. The text goes as UTF-8 bytes both ways, not through the
 * console's code page. Measured on both Windows kinds on 7 October 2026: a write and a read take 2 to 4 s on
 * Proxmox QEMU and about 8 s on a Mac's Tart, most of it the desktop session's scheduled task and PowerShell starting.
 */
export const WINDOWS_CLIPBOARD = {
  read: "$t=Get-Clipboard -Raw;if($t){$b=[Text.Encoding]::UTF8.GetBytes($t);$o=[Console]::OpenStandardOutput();$o.Write($b,0,$b.Length);$o.Flush()}",
  write: "$m=[IO.MemoryStream]::new();[Console]::OpenStandardInput().CopyTo($m);Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($m.ToArray()))",
} as const;

/** The commands that read and write a box's clipboard in its desktop session, for a desktop whose server moves none; null where bb-box has none. */
export function clipboardCommands(os: GuestOs): { readonly read: string; readonly write: string } | null {
  return os === "macos" ? MAC_CLIPBOARD : os === "windows" ? WINDOWS_CLIPBOARD : null;
}

/** Where a command runs: as the transport runs it, or in the box's logged-in desktop session. */
export type Session = "default" | "desktop";

/**
 * Puts a Linux command in the desktop session: the display and the session
 * bus of the box user's login. Values the box already sets are kept.
 */
const LINUX_DESKTOP =
  'export DISPLAY="${DISPLAY:-:0}" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; ' +
  'export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"; ';

/**
 * bb-box's launcher in a macOS image (#628), which a desktop command goes
 * through where the box has it: what the command starts is attributed by
 * TCC to the launcher, which has the microphone, the camera, the system's
 * audio and what sshd has, rather than to sshd, for which nothing can be
 * asked (setup/tart/guest/launcher.sh).
 */
export const MAC_LAUNCHER = "/usr/local/libexec/bb-box/Launcher.app/Contents/MacOS/bb-box-launcher";

/**
 * Unlocks a pool Mac's signing keychain (058) in the command's own session:
 * a keychain unlocks per session, and codesign in a session where it is
 * locked asks for its password, in a dialog on the desktop or not at all.
 */
const MAC_UNLOCK =
  'bb_keychain="$HOME/Library/Keychains/bb-box-signing.keychain-db"; [ ! -f "$bb_keychain" ] || /usr/bin/security unlock-keychain -p "" "$bb_keychain" 2>/dev/null; unset bb_keychain; ';

/**
 * Puts a macOS command in the box user's desktop session (030). sudo gives
 * `launchctl asuser` the root it needs, and runs the command as the box user
 * again, with a fresh environment, so `script` sources the env file itself.
 * A no-op goes through the wrapper first, so a Mac whose sudoers lacks the
 * rule fails with the rule to add. `sudo -l` would not do: it allows a
 * command that needs a password. The command goes through the launcher where
 * the box has it.
 */
function macDesktop(script: string): string {
  const wrapper = '/bin/launchctl asuser "$bb_uid" /usr/bin/sudo -n -u "$bb_user" --';
  return (
    `bb_uid=$(id -u) bb_user=$(id -un) bb_console=$(stat -f %Su /dev/console 2>/dev/null); ` +
    `if [ "$bb_console" != "$bb_user" ]; then ` +
    `printf 'bb-box: there is no desktop session to join: %s is not logged in to the desktop (the console belongs to %s).\\n' "$bb_user" "\${bb_console:-nobody}" >&2; ` +
    `exit ${DESKTOP_EXITS.noSession}; fi; ` +
    `if ! sudo -n ${wrapper} /usr/bin/true </dev/null >/dev/null 2>&1; then ` +
    `printf 'bb-box: sudo does not let %s run commands in the desktop session. Mac setup adds this rule as /etc/sudoers.d/bb-box-desktop:\\n%s ALL=(root) NOPASSWD: /bin/launchctl asuser %s /usr/bin/sudo -n -u %s -- *\\n' "$bb_user" "$bb_user" "$bb_uid" "$bb_user" >&2; ` +
    `exit ${DESKTOP_EXITS.refused}; fi; ` +
    `bb_launch=; [ ! -x ${MAC_LAUNCHER} ] || bb_launch=${MAC_LAUNCHER}; ` +
    `exec sudo -n ${wrapper} $bb_launch "\${SHELL:-/bin/sh}" -c ${sh(LOADS_ENV + script)}`
  );
}

export interface CommandOptions {
  readonly cwd?: string;
  readonly session?: Session;
  /** The env file's new contents, written before the command runs. */
  readonly env?: string;
  /** Stops the command and everything it started, in the box, after this long. */
  readonly timeoutMs?: number;
  /** On Linux and macOS, runs the command as a job, whose result outlives bb-box (#405). */
  readonly job?: JobOptions;
  readonly stdinBytes?: number;
}

export interface JobOptions {
  /** The job's ID, from newJobId. */
  readonly id: string;
  /** Jobs whose results bb-box has, whose files go first. */
  readonly forget: readonly string[];
  /** Also remove the files of jobs older than JOB_DAYS, as bb-box does once per box after it starts. */
  readonly prune: boolean;
  readonly maxOutputBytes?: number;
}

/** Where box_run's commands keep their output and exit status, relative to the box user's home (#405). */
export const JOBS_DIR = ".local/state/bb-box/jobs";
/** Days a job's files stay when bb-box does not remove them. */
export const JOB_DAYS = 7;
/** A job's ID, as newJobId makes it. */
export const JOB_ID = /^[0-9a-f]{12}$/;

export function newJobId(): string {
  return randomBytes(6).toString("hex");
}

function jobDir(id: string): string {
  if (!JOB_ID.test(id)) throw new Error(`"${id}" is not a job ID.`);
  return `"$HOME/${JOBS_DIR}/${id}"`;
}

function jobHalf(maxOutputBytes: number): number {
  return Math.max(1, Math.floor(maxOutputBytes / 2));
}

function jobOutputEmitter(half: number): string {
  const obs = Math.min(half, 65536);
  return (
    `bb_emit() { ` +
    `bb_s=$(wc -c < "$1") || return 1; ` +
    `bb_s=$((bb_s + 0)); ` +
    `[ "$bb_s" -gt 0 ] || return 0; ` +
    `bb_p=$2; ` +
    `if [ $((bb_p + bb_s)) -le ${half * 2} ]; then ` +
    `head -c "$bb_s" "$1"; ` +
    `else ` +
    `[ "$bb_p" -le ${half} ] && { head -c $((${half + 1} - bb_p)) "$1" || return 1; }; ` +
    `bb_o=$((bb_s - ${half})); ` +
    `[ "$bb_o" -ge 0 ] || bb_o=0; ` +
    `dd if="$1" ibs=1 skip="$bb_o" count=$((bb_s - bb_o)) obs=${obs} 2>/dev/null; ` +
    `fi; ` +
    `}; `
  );
}

export function jobOutputIncomplete(id: string, stderr: string): boolean {
  if (!JOB_ID.test(id)) throw new Error(`"${id}" is not a job ID.`);
  return new RegExp(`bb-box: job ${id}: (?:stdout|stderr) could not be read in full from [^\\n]+\\.`).test(stderr);
}

function jobOutputIncompleteLines(id: string): string {
  return (
    `[ -z "$bb_mo" ] || echo "bb-box: job ${id}: stdout could not be read in full from $bb_job/out." >&2; ` +
    `[ -z "$bb_me" ] || echo "bb-box: job ${id}: stderr could not be read in full from $bb_job/err." >&2; `
  );
}

/**
 * Runs `run` with its output and exit status in files in the job's
 * directory, then sends the kept head and tail of each file. The files stay,
 * for jobScript, until bb-box's next command in the box removes them: a
 * write to a connection bb-box has dropped can still succeed, as
 * `docker exec` takes it, so the job cannot tell whether bb-box got its
 * result. Where the files cannot be made, it runs `run` as it is; when the
 * status cannot be written, as on a full disk, it says the output may be cut
 * short; when a stream cannot be read in full, it says so on stderr and
 * keeps the job files.
 */
function inJob(job: JobOptions, run: string): string {
  const jobs = `"$HOME/${JOBS_DIR}"`;
  const file = (name: string) => `"$bb_job/${name}"`;
  const forget = job.forget.map(jobDir).join(" ");
  const half = jobHalf(job.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  return (
    `bb_run() {\n${run}\n}\n` +
    `bb_job=${jobDir(job.id)}; ` +
    `if [ -n "\${HOME:-}" ] && mkdir -p "$bb_job" 2>/dev/null && : >${file("out")} 2>/dev/null; then ` +
    (forget ? `rm -rf ${forget}; ` : "") +
    (job.prune ? `find ${jobs} -mindepth 1 -maxdepth 1 -mtime +${JOB_DAYS} -exec rm -rf {} + 2>/dev/null; ` : "") +
    `(bb_run) >${file("out")} 2>${file("err")}; bb_status=$?; ` +
    `echo "$bb_status" >${file("status")} 2>/dev/null || bb_full=1; ` +
    jobOutputEmitter(half) +
    `bb_mo=; bb_me=; ` +
    `[ ! -s ${file("out")} ] || bb_emit ${file("out")} 0 || bb_mo=1; ` +
    `[ ! -s ${file("err")} ] || bb_emit ${file("err")} 0 >&2 || bb_me=1; ` +
    `if [ -n "\${bb_full:-}" ]; then rm -rf "$bb_job"; echo "bb-box: the box's disk may be full: the command's output may be cut short." >&2; ` +
    `else ${jobOutputIncompleteLines(job.id)}fi; ` +
    `exit "$bb_status"; fi; bb_run`
  );
}

function assertJobId(id: string): void {
  if (!JOB_ID.test(id)) throw new Error(`"${id}" is not a job ID.`);
}

/** A job's directory in a Windows box, as PowerShell names it. */
function windowsJobDir(id: string): string {
  assertJobId(id);
  return `(Join-Path $HOME '.local\\state\\bb-box\\jobs\\${id}')`;
}

/**
 * Copies a job's file, or its last `tail` bytes, to a stream; the command
 * that writes it may still hold it open.
 */
const WINDOWS_EMIT =
  "function bbEmit($s,$p,$n){if(Test-Path -LiteralPath $p){$f=[IO.File]::Open($p,'Open','Read','ReadWrite');try{if($n -and $f.Length -gt $n){$null=$f.Seek(-$n,'End')};$f.CopyTo($s);$s.Flush()}finally{$f.Close()}}};";

const POWERSHELL_ESCAPE_QUOTES = "'[''\\u2018-\\u201b]','$&$&'";

/**
 * A job in a Windows box (#414). sshd ends every process of a command when
 * the command's PowerShell exits, so a command that is to outlive bb-box's
 * connection must start outside it. The script goes in a file in the job's
 * directory and stdin in another, and WMI starts cmd, which runs the script
 * in a PowerShell with the job's files as its stdin, output and error, then
 * writes its exit code to the status file. The command waits on cmd's
 * process, passes the files on, and exits with the status. A watchdog, a
 * second PowerShell that WMI starts beside it and that holds cmd's handle,
 * stops cmd and all it started at the timeout and writes status 1, as the
 * watchdog of a command in the session gives; it ends with the job, or when
 * the job ends first. If bb-box drops the connection, the job and the
 * watchdog go on, and jobScript reads the files. A process WMI starts has
 * the user's environment, not the session's, so the script loads the env
 * itself. One PowerShell start, about 155 ms, is the job's cost over a
 * command in the session (measured on 7 October 2026).
 */
function windowsJob(job: JobOptions, script: string, timeoutMs: number | undefined, envText: string | undefined, stdinBytes?: number): string {
  assertJobId(job.id);
  for (const id of job.forget) assertJobId(id);
  const scriptPath = "(Join-Path $bbJob 'script.ps1')";
  const carryPrefix = envText === undefined ? "" : `'$bbBoxText='''+[regex]::Replace(${envText},${POWERSHELL_ESCAPE_QUOTES})+''';'+`;
  const writeScript =
    `$bbBody=${ps(scriptText(script))};` +
    `[IO.File]::WriteAllText(${scriptPath},${carryPrefix}${ps(PRELUDE)}+'& ([scriptblock]::Create('''+[regex]::Replace($bbBody,${POWERSHELL_ESCAPE_QUOTES})+'''));exit 0',[Text.UTF8Encoding]::new($true));`;
  const readStdinFirst =
    stdinBytes !== undefined && stdinBytes > 0
      ? `New-Item -ItemType Directory -Force -Path $bbJobs|Out-Null;$bbIn=Join-Path $bbJobs '${job.id}.in';${copyStdinToFile("$bbIn", stdinBytes, STAGE_STALL_MS, "bb-box: the command did not run: ")};`
      : "";
  const writeStdin =
    stdinBytes === 0
      ? "[IO.File]::WriteAllBytes((Join-Path $bbJob 'in'),[byte[]]@());"
      : stdinBytes !== undefined && stdinBytes > 0
        ? "Move-Item -Force -LiteralPath $bbIn -Destination (Join-Path $bbJob 'in');"
        : "$f=[IO.File]::Create((Join-Path $bbJob 'in'));try{[Console]::OpenStandardInput().CopyTo($f)}finally{$f.Close()};";
  const forget = job.forget.length
    ? `foreach($j in ${ps(job.forget.join(" "))} -split ' '){Remove-Item -Recurse -Force -LiteralPath (Join-Path $bbJobs $j) -ErrorAction Ignore};`
    : "";
  // A path in the job's directory, in double quotes, for cmd's command line.
  const at = (name: string) => `$q+(Join-Path $bbJob '${name}')+$q`;
  const run =
    `$bbCl='cmd /d /v:on /s /c '+$q+$q+[Environment]::ProcessPath+$q+' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '+${at("script.ps1")}+` +
    `' <'+${at("in")}+' >'+${at("out")}+' 2>'+${at("err")}+` +
    `' & echo !errorlevel!>'+${at("status.tmp")}+' & move /y '+${at("status.tmp")}+' '+${at("status")}+' >nul'+$q;`;
  const start = (command: string, what: string) =>
    // Its console hidden: in the desktop session it would be a window over the desktop (#916).
    `$bbR=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${command};CurrentDirectory=(Get-Location -PSProvider FileSystem).ProviderPath;ProcessStartupInformation=(New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0})};` +
    `if($bbR.ReturnValue -ne 0 -or -not $bbR.ProcessId){[Console]::Error.WriteLine('bb-box: Windows did not start the ${what}: Win32_Process Create returned '+$bbR.ReturnValue+'.');exit 1};`;
  // The watchdog's own script: stop the job at its timeout, unless it ended first, and say it timed out.
  const dog =
    timeoutMs === undefined
      ? ""
      : `$d=$env:BB_BOX_JOB;$p=Get-Process -Id $env:BB_BOX_JOB_PID -ErrorAction Ignore;if($p.ProcessName -ne 'cmd'){$p=$null};` +
        `if($p -and -not $p.WaitForExit(${Math.ceil(timeoutMs)})){taskkill /T /F /PID $p.Id *>$null;$p.WaitForExit();` +
        `[IO.File]::WriteAllText((Join-Path $d 'status.tmp'),'1');Move-Item -Force -LiteralPath (Join-Path $d 'status.tmp') -Destination (Join-Path $d 'status')}`;
  // The watchdog's command line carries the job's directory and cmd's process ID itself, as a WMI start carries no variables.
  const dogLine =
    timeoutMs === undefined
      ? ""
      : `$bbDogScript='$env:BB_BOX_JOB='+[char]39+$bbJob.Replace([string][char]39,[string][char]39*2)+[char]39+';$env:BB_BOX_JOB_PID='+$bbCmd+';'+${ps(dog)};` +
        `$bbDogLine=$q+[Environment]::ProcessPath+$q+' -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($bbDogScript));` +
        start("$bbDogLine", "watchdog for the job");
  return (
    `$bbJobs=Join-Path $HOME '.local\\state\\bb-box\\jobs';$bbJob=Join-Path $bbJobs '${job.id}';$q=[char]34;` +
    forget +
    (job.prune
      ? `Get-ChildItem -Directory -LiteralPath $bbJobs -ErrorAction Ignore|Where-Object LastWriteTime -lt (Get-Date).AddDays(-${JOB_DAYS})|Remove-Item -Recurse -Force -ErrorAction Ignore;` +
        `Get-ChildItem -File -LiteralPath $bbJobs -Filter '*.in' -ErrorAction Ignore|Where-Object{$_.Name -cmatch '^[0-9a-f]{12}\\.in$' -and $_.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddMinutes(-${STAGED_PRUNE_MINUTES})}|ForEach-Object{Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Ignore};` +
        PRUNE_STAGED
      : "") +
    readStdinFirst +
    "New-Item -ItemType Directory -Force -Path $bbJob|Out-Null;" +
    writeScript +
    writeStdin +
    run +
    start("$bbCl", "job") +
    "$bbCmd=$bbR.ProcessId;" +
    dogLine +
    // Waits on cmd's handle, not by polling; a cmd that ended already has written the status.
    "try{(Get-Process -Id $bbCmd -ErrorAction Stop).WaitForExit()}catch{};" +
    "$bbStatus=Join-Path $bbJob 'status';" +
    // The watchdog writes the status of a job it stopped a moment after cmd ends.
    "for($i=0;-not (Test-Path -LiteralPath $bbStatus) -and $i -lt 50;$i++){Start-Sleep -Milliseconds 100};" +
    "if(-not (Test-Path -LiteralPath $bbStatus)){[Console]::Error.WriteLine('bb-box: the job ended without an exit status: the box'+[char]39+'s disk may be full.');exit 1};" +
    WINDOWS_EMIT +
    "bbEmit ([Console]::OpenStandardOutput()) (Join-Path $bbJob 'out') 0;bbEmit ([Console]::OpenStandardError()) (Join-Path $bbJob 'err') 0;" +
    "exit [int](Get-Content -Raw -LiteralPath $bbStatus)"
  );
}

/**
 * Reads a job in a Linux or macOS box. Exits 0 once the job has ended, with
 * its exit status on stdout's first line, then its stdout, and its stderr;
 * 4 while it runs, with the last `tailBytes` of each stream so far; 3 when
 * there is no such job (#405).
 */
export function jobScript(id: string, tailBytes: number, os: GuestOs = "linux"): string {
  if (os === "windows") {
    const tail = Math.floor(tailBytes);
    return (
      `$d=${windowsJobDir(id)};if(-not (Test-Path -LiteralPath $d)){exit 3};` +
      WINDOWS_EMIT +
      "$o=[Console]::OpenStandardOutput();$e=[Console]::OpenStandardError();$s=Join-Path $d 'status';" +
      "if(Test-Path -LiteralPath $s){$b=[Text.Encoding]::UTF8.GetBytes((Get-Content -Raw -LiteralPath $s).Trim()+[char]10);$o.Write($b,0,$b.Length);" +
      "bbEmit $o (Join-Path $d 'out') 0;bbEmit $e (Join-Path $d 'err') 0;exit 0};" +
      `bbEmit $o (Join-Path $d 'out') ${tail};bbEmit $e (Join-Path $d 'err') ${tail};exit 4`
    );
  }
  const half = Math.max(1, Math.floor(tailBytes));
  return (
    `bb_job=${jobDir(id)}; [ -d "$bb_job" ] || exit 3; ` +
    `if [ -s "$bb_job/status" ]; then ` +
    jobOutputEmitter(half) +
    `{ bb_p=$(wc -c < "$bb_job/status") && bb_p=$((bb_p + 0)) && [ "$bb_p" -gt 0 ] && head -c "$bb_p" "$bb_job/status"; } || exit 5; ` +
    `bb_mo=; bb_me=; ` +
    `bb_emit "$bb_job/out" "$bb_p" || bb_mo=1; ` +
    `bb_emit "$bb_job/err" 0 >&2 || bb_me=1; ` +
    jobOutputIncompleteLines(id) +
    `[ -z "$bb_mo$bb_me" ] || exit 5; ` +
    `exit 0; fi; ` +
    `tail -c ${Math.floor(tailBytes)} "$bb_job/out"; tail -c ${Math.floor(tailBytes)} "$bb_job/err" >&2; exit 4`
  );
}

/**
 * What a command stopped in the box at its timeout exits with: GNU
 * timeout's TERM, then KILL 5 s later, on Linux, the same from MAC_TIMEOUT
 * on macOS, and taskkill's on Windows.
 */
export function timedOutExits(os: GuestOs): readonly number[] {
  return os === "windows" ? [1] : [124, 137];
}

/**
 * GNU timeout -k 5, in the Perl every Mac has, since macOS has no timeout:
 * runs its arguments in a process group of their own, and after the given
 * seconds sends the group TERM, then KILL 5 s later if the command is still
 * there. Once a timed-out command ends, what is left of the group is
 * killed, so nothing it started runs on. Exits as GNU timeout does: 124 when
 * it timed out, 128 and the signal when the command died of one.
 */
const MAC_TIMEOUT = String.raw`my $t = shift;
my $pid = fork;
die "bb-box: fork: $!\n" unless defined $pid;
if (!$pid) { setpgrp(0, 0); exec @ARGV or exit 127 }
my $timed = 0;
$SIG{ALRM} = sub { $timed = 1; kill "TERM", -$pid; $SIG{ALRM} = sub { kill "KILL", -$pid }; alarm 5 };
alarm $t;
my $r;
do { $r = waitpid($pid, 0) } until $r == $pid || ($r == -1 && !$!{EINTR});
my $s = $?;
alarm 0;
if ($timed) { kill "KILL", -$pid; exit(($s & 127) == 9 ? 137 : 124) }
exit(($s & 127) ? 128 + ($s & 127) : $s >> 8);`;

/**
 * Runs `script` under MAC_TIMEOUT, or as it is on a Mac without Perl, in a
 * shell that has the env file's variables already.
 */
function macTimeout(script: string, timeoutMs: number): string {
  const shell = `"\${SHELL:-/bin/sh}" -c ${sh(LOADS_ENV + script)}`;
  return `if [ -x /usr/bin/perl ]; then exec /usr/bin/perl -e ${sh(MAC_TIMEOUT)} ${Math.ceil(timeoutMs / 1000)} ${shell}; else exec ${shell}; fi`;
}

export const ENV_FILE_UNWRITTEN = "bb-box: the box's env file is not written.";
export const ENV_NOT_LOADED = "bb-box: the box's variables did not load in this command.";

const FILE_IN_USE_TRIES = 40;
const FILE_IN_USE_PAUSE_MS = 50;

const WINDOWS_TEXT = "$bbBoxText";
const WINDOWS_HOLDS = "$bbBoxHolds";

function windowsSays(line: string): string {
  return `[Console]::Error.WriteLine(${ps(line)})`;
}

function windowsLoad(text: string): string {
  return `try { . ([scriptblock]::Create(${text})) } catch { ${windowsSays(ENV_NOT_LOADED)} }`;
}

function windowsWhileInUse(step: string): string {
  return `for ($bbBoxTry = 1; ; $bbBoxTry++) { try { ${step}; break } catch { if ($bbBoxTry -ge ${FILE_IN_USE_TRIES}) { throw }; Start-Sleep -Milliseconds ${FILE_IN_USE_PAUSE_MS} } }`;
}

const WINDOWS_LOAD_FILE =
  `if (Test-Path -LiteralPath $bbBoxEnv) { try { ${windowsWhileInUse("$bbBoxFile = [IO.File]::ReadAllText($bbBoxEnv)")}; ` +
  `. ([scriptblock]::Create($bbBoxFile)) } catch { ${windowsSays(ENV_NOT_LOADED)} } }`;

function windowsLoads(load: string): string {
  return `[Environment]::SetEnvironmentVariable('BB_THREAD_ID', $null); ${load}; `;
}

function windowsWrite(env: string): string {
  return (
    `${WINDOWS_TEXT} = ${ps(env)}; ` +
    `${WINDOWS_HOLDS} = { try { [IO.File]::ReadAllText($bbBoxEnv) -ceq ${WINDOWS_TEXT} } catch { $false } }; ` +
    `if (-not (& ${WINDOWS_HOLDS})) { $bbBoxNew = "$bbBoxEnv.$PID.new"; ` +
    `try { $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($bbBoxEnv)); [IO.File]::WriteAllText($bbBoxNew, ${WINDOWS_TEXT}); ` +
    `${windowsWhileInUse("[IO.File]::Move($bbBoxNew, $bbBoxEnv, $true)")} } ` +
    `catch { try { [IO.File]::Delete($bbBoxNew) } catch {}; if (-not (& ${WINDOWS_HOLDS})) { try { [IO.File]::Delete($bbBoxEnv) } catch {}; ${windowsSays(ENV_FILE_UNWRITTEN)} } } }; `
  );
}

function windowsCommand(script: string, options: CommandOptions): string {
  const file = `$bbBoxEnv = Join-Path $HOME ${ps(envFile("windows"))}; `;
  const write = options.env === undefined ? "" : file + windowsWrite(options.env);
  const fromFile = windowsLoads(WINDOWS_LOAD_FILE);
  const cd = options.cwd ? `Set-Location -LiteralPath ${ps(options.cwd)} -ErrorAction Stop; ` : "";
  const carried = options.env === undefined ? undefined : WINDOWS_TEXT;
  const load = carried ? windowsLoads(windowsLoad(carried)) : fromFile;
  const elsewhere = `${carried ? "" : file}${load}${cd}${script}`;
  if (options.session === "desktop") return `${write}${desktopScript(elsewhere, options.timeoutMs, carried, options.stdinBytes)}`;
  // A job's runner keeps the timeout itself, as it outlives this command (#414).
  if (options.job) return `${NO_DETACH}${write || file}${windowsJob(options.job, elsewhere, options.timeoutMs, carried, options.stdinBytes)}`;
  return `${windowsTimeout(options.timeoutMs)}${write || file}${load}${cd}${script}`;
}

const UNIX_TEXT = "bb_box_env";

function unixLoad(load: string): string {
  return `if [ -n "\${ZSH_VERSION-}" ]; then ${load}; else command ${load}; fi 2>/dev/null || echo ${sh(ENV_NOT_LOADED)} >&2; `;
}

/**
 * Wraps `script` so it runs with the thread's environment, in `cwd` when
 * given. The whole script runs in `cwd`, or none of it does. On Linux and
 * macOS, each shell it starts begins with LOADS_ENV, so the box's shell
 * startup file leaves loading the env file to it: once per command.
 */
export function command(os: GuestOs, script: string, options: CommandOptions = {}): string {
  if (os === "windows") return windowsCommand(script, options);
  const file = `"$HOME/${envFile(os)}"`;
  const write =
    options.env === undefined
      ? ""
      : `${UNIX_TEXT}=${sh(options.env)}; (umask 077 && mkdir -p "$HOME/${posix.dirname(envFile(os))}" && printf '%s' "$${UNIX_TEXT}" > ${file}.$$ && mv -f ${file}.$$ ${file}) 2>/dev/null || { rm -f ${file}.$$ 2>/dev/null; { ${unixAccessFileCheck(os, envDigest(options.env))}; } 2>/dev/null || { rm -f ${file} 2>/dev/null; echo ${sh(ENV_FILE_UNWRITTEN)} >&2; }; }; `;
  const load = write ? `${unixLoad(`eval "$${UNIX_TEXT}"`)}unset ${UNIX_TEXT}; ` : `if [ -r ${file} ]; then ${unixLoad(`. ${file}`)}fi; `;
  const env = `unset BB_THREAD_ID; ${load}`;
  const cd = options.cwd ? `cd -- ${sh(options.cwd)} || exit 1; ` : "";
  if (os === "macos") {
    // Killing the local ssh leaves the command running in the box, as on Linux.
    const timed = options.timeoutMs === undefined ? script : macTimeout(script, options.timeoutMs);
    const run = options.job ? inJob(options.job, timed) : timed;
    return LOADS_ENV + (options.session === "desktop" ? macDesktop(`${write}${env}${MAC_UNLOCK}${cd}${run}`) : `${write}${env}${MAC_UNLOCK}${cd}${run}`);
  }
  const desktop = options.session === "desktop" ? LINUX_DESKTOP : "";
  const job = (run: string) => (options.job ? inJob(options.job, run) : run);
  if (options.timeoutMs === undefined) return `${LOADS_ENV}${write}${env}${desktop}${cd}${job(script)}`;
  // Killing the local ssh leaves the command running in the box. GNU timeout
  // gives the script its own process group and stops all of it.
  const shell = `"\${SHELL:-/bin/sh}" -c ${sh(LOADS_ENV + script)}`;
  const timeout = `timeout -k 5 ${options.timeoutMs / 1000} ${shell}`;
  return `${LOADS_ENV}${write}${env}${desktop}${cd}${job(`if command -v timeout >/dev/null 2>&1; then exec ${timeout}; else exec ${shell}; fi`)}`;
}

function unixAccessFileCheck(os: "linux" | "macos", digest: string): string {
  const sum = os === "macos" ? "shasum -a 256" : "sha256sum";
  return `[ "$(${sum} < "$HOME/${envFile(os)}" | cut -d' ' -f1)" = ${digest} ]`;
}

function envDigest(env: string): string {
  return createHash("sha256").update(env).digest("hex");
}

export function accessFileRemoval(os: GuestOs, wanted?: string): string {
  if (os === "windows") {
    const file = `(Join-Path $HOME ${ps(envFile(os))})`;
    const remove = `Remove-Item -LiteralPath ${file} -Force -ErrorAction SilentlyContinue`;
    if (wanted === undefined) return remove;
    const holds = `try { (Get-FileHash -Algorithm SHA256 -LiteralPath ${file} -ErrorAction Stop).Hash -eq '${envDigest(wanted)}' } catch { $false }`;
    return `if (-not $(${holds})) { ${remove} }`;
  }
  const remove = `rm -f "$HOME/${envFile(os)}"`;
  return wanted === undefined ? remove : `{ ${unixAccessFileCheck(os, envDigest(wanted))}; } 2>/dev/null || ${remove}`;
}

export function accessFileRewrite(os: GuestOs, env: string): string {
  const check = os === "windows" ? `if (-not (& ${WINDOWS_HOLDS})) { exit 1 }` : unixAccessFileCheck(os, envDigest(env));
  return command(os, check, { env });
}

/**
 * As on Linux, killing the local ssh leaves the command running in the box.
 * sshd runs it in a job that ends all its processes when its PowerShell
 * exits, so a watchdog in the job ends that PowerShell after `timeoutMs`,
 * rounded up to a second, and the job ends the rest. A command that finishes
 * first ends the watchdog with it. The watchdog has a console of its own, so
 * it does not hold the command's output open, and ping waits a second
 * between pings.
 */
function windowsTimeout(timeoutMs: number | undefined): string {
  if (timeoutMs === undefined) return "";
  const pings = Math.ceil(timeoutMs / 1000) + 1;
  return `Start-Process -WindowStyle Hidden cmd -ArgumentList '/d', '/c', ('ping -n ${pings} 127.0.0.1 >nul & taskkill /F /PID ' + $PID + ' >nul') -ErrorAction Ignore; `;
}

/** The names to take, valid and once each. */
export function accessNames(access: Pick<Access, "names"> | undefined): string[] {
  return [...new Set((access?.names ?? []).filter((name) => NAME.test(name)))].sort();
}

export function accessGroups(access: Pick<Access, "names" | "allOf"> | undefined): string[][] {
  if (!access?.allOf?.length) return [];
  const unconditional = new Set(accessNames(access));
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const raw of access.allOf) {
    const group = [...new Set(raw.filter((name) => NAME.test(name)))].sort();
    if (!group.length || group.every((name) => unconditional.has(name))) continue;
    const key = group.join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(group);
  }
  return groups.sort((a, b) => a.join("\0").localeCompare(b.join("\0")));
}

export function accessProject(access: Pick<Access, "project"> | undefined): AccessProject | undefined {
  const id = access?.project?.id;
  if (!id || !PROJECT_ID.test(id)) return undefined;
  const names = [...new Set((access.project?.names ?? []).filter((name) => NAME.test(name)))].sort();
  return { id, names };
}

function allListedAccessNames(access: Pick<Access, "names" | "allOf" | "project"> | undefined): string[] {
  return [...new Set([...accessNames(access), ...accessGroups(access).flat(), ...(accessProject(access)?.names ?? [])])].sort();
}

function linuxPatternLines(names: readonly string[], groups: readonly (readonly string[])[]): string {
  const lines = [`pat=${sh(names.join("|"))}`];
  for (const group of groups) {
    const cond = group.map((name) => `grep -qzE ${sh(`^${name}=.+`)} "$e" 2>/dev/null`).join(" && ");
    const extra = group.filter((name) => !names.includes(name));
    lines.push(`if ${cond}; then pat="\${pat:+\${pat}|}${extra.join("|")}"; fi`);
  }
  return lines.join("\n      ");
}

const POSIX_KEEP_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "TERM", "TMPDIR", "LANG"] as const;
const POSIX_KEEP_CASE = POSIX_KEEP_NAMES.join(" | ");

function posixClearAccessLoaded(): string {
  return String.raw`if [ -n "${"$"}{${ACCESS_LOADED_VAR}:-}" ]; then
  _bb_rest="${"$"}{${ACCESS_LOADED_VAR}} "
  while [ -n "$_bb_rest" ]; do
    _bb_name="${"$"}{_bb_rest%% *}"
    _bb_rest="${"$"}{_bb_rest#* }"
    case "$_bb_name" in
      "" | *[!A-Za-z0-9_]* | [0-9]* | ${POSIX_KEEP_CASE}) ;;
      *) unset "$_bb_name" ;;
    esac
  done
  unset _bb_rest _bb_name ${ACCESS_LOADED_VAR}
fi
`;
}

function posixApplyLoaded(project: AccessProject | undefined): string {
  const clearLoaded = posixClearAccessLoaded();
  return String.raw`${clearLoaded}_bb_l=
_bb_p=${sh(project?.names.join(" ") ?? "")}
_bb_km=0
_bb_kp=0
if [ -n "${"$"}{BB_PROJECT_ID:-}" ]; then
  _bb_kp=1
  if [ "${"$"}{BB_PROJECT_ID}" != ${sh(project?.id ?? "")} ]; then _bb_km=1; fi
fi
_bb_set() {
  case " $_bb_p " in
    *" $1 "*) _bb_k=$_bb_kp ;;
    *) _bb_k=$_bb_km ;;
  esac
  if [ "$_bb_k" = 0 ] || eval "[ -z \"\${$1+x}\" ]"; then
    export "$1=$2"
    case "$1" in
      ${POSIX_KEEP_CASE}) ;;
      *) case " $_bb_l " in *" $1 "*) ;; *) _bb_l="${"$"}{_bb_l:+$_bb_l }$1" ;; esac ;;
    esac
  fi
}
eval "$_bb_out"
if [ -n "$_bb_l" ]; then export ${ACCESS_LOADED_VAR}="$_bb_l"; fi
unset _bb_l _bb_p _bb_km _bb_kp _bb_k _bb_out
unset -f bb_box_access _bb_set
`;
}

/**
 * Sets the named variables from the newest marked access holder below
 * `parent`, or from the newest worker with the most of them when no holder
 * is running, afresh each time the env file is sourced. Rescans once before
 * falling back so a renewal does not slip through, overlays a project's own
 * names from the newest matching agent root, and clears names an earlier
 * load exported when they are no longer present. Values never reach the
 * disk. Needs GNU grep and sed.
 */
function accessLoader(access: Access): string {
  const names = accessNames(access);
  const groups = accessGroups(access);
  const project = accessProject(access);
  const hasMachine = names.length > 0 || groups.length > 0;
  const hasProjectVars = Boolean(project && project.names.length > 0);
  const clearLoaded = posixClearAccessLoaded();
  if (!hasMachine && !hasProjectVars) return clearLoaded;
  const patLines = linuxPatternLines(names, groups);
  const holderPattern = sh(`^${HOLDER_MARK}=${HOLDER_MARK_VALUE}$`);
  const formatLine = String.raw`LC_ALL=C sed -z "s/'/'\\\\''/g; s/^\\([A-Za-z_][A-Za-z0-9_]*\\)=\\(.*\\)/_bb_set \\1 '\\2'/" | tr '\0' '\n'`;
  const projectFn = hasProjectVars
    ? String.raw`  bb_project() {
    _list=$1
    set --
    while read -r _ pid _; do
      [ -n "$pid" ] && set -- "$@" "/proc/$pid/environ"
    done <<BB_BOX_PIDS
$_list
BB_BOX_PIDS
    [ "$#" -gt 0 ] || return 0
    matches=$(grep -l -z ${sh(`^BB_PROJECT_ID=${project!.id}$`)} "$@" 2>/dev/null || :)
    [ -n "$matches" ] || return 0
    roots=$(LC_ALL=C awk -v matches="$matches" '
      BEGIN {
        n = split(matches, m, "\n")
        for (i = 1; i <= n; i++) {
          p = m[i]; sub(/^\/proc\//, "", p); sub(/\/environ$/, "", p)
          if (p != "") hit[p] = 1
        }
      }
      { up[$2] = $3; ord[++k] = $2 }
      END {
        for (i = 1; i <= k; i++) {
          pid = ord[i]
          if (!(pid in hit)) continue
          anc = 0; steps = 0
          for (a = up[pid]; a in up && a != pid && ++steps < 64; a = up[a]) {
            if (a in hit) { anc = 1; break }
          }
          if (!anc) print "/proc/" pid "/environ"
        }
      }' <<BB_BOX_PIDS
$_list
BB_BOX_PIDS
    )
    while read -r e; do
      [ -n "$e" ] || continue
      if grep -qz ${holderPattern} "$e" 2>/dev/null; then continue; fi
      found=$(grep -zE ${sh(`^(${project!.names.join("|")})=`)} "$e" 2>/dev/null |
        ${formatLine})
      if [ -n "$found" ]; then printf '%s\n' "$found"; return 0; fi
    done <<BB_BOX_MATCHES
$roots
BB_BOX_MATCHES
    return 0
  }
`
    : "";
  const emitProject = hasProjectVars ? 'bb_project "$pids"; ' : "";
  const body = hasMachine
    ? String.raw`  bb_holder() {
    while read -r _ pid _; do
      [ -n "$pid" ] || continue
      e="/proc/$pid/environ"
      if grep -qz ${holderPattern} "$e" 2>/dev/null; then
        ${patLines}
        if [ -n "$pat" ]; then
          found=$(grep -zE "^($pat)=" "$e" 2>/dev/null |
            ${formatLine})
          if [ -n "$found" ]; then printf '%s\n' "$found"; return 0; fi
        fi
        if grep -qz ${holderPattern} "$e" 2>/dev/null; then return 0; fi
      fi
    done <<BB_BOX_PIDS
$1
BB_BOX_PIDS
    return 1
  }
${projectFn}  pids=$(bb_pids)
  if bb_holder "$pids"; then ${emitProject}exit 0; fi
  pids=$(bb_pids)
  if bb_holder "$pids"; then ${emitProject}exit 0; fi
  best= most=0
  while read -r _ pid _; do
    [ -n "$pid" ] || continue
    e="/proc/$pid/environ"
    ${patLines}
    [ -n "$pat" ] || continue
    count=$(grep -zcE "^($pat)=" "$e" 2>/dev/null) || continue
    [ "$count" -gt "$most" ] || continue
    found=$(grep -zE "^($pat)=" "$e" 2>/dev/null |
      ${formatLine})
    if [ -n "$found" ]; then best=$found most=$count; fi
  done <<BB_BOX_PIDS
$pids
BB_BOX_PIDS
  if [ -n "$best" ]; then printf '%s\n' "$best"; fi
  ${emitProject}:`
    : String.raw`${projectFn}  pids=$(bb_pids)
  bb_project "$pids"`;
  return String.raw`bb_box_access() (
  PATH="${"$"}{PATH:+${"$"}PATH:}/usr/bin:/bin"
  bb_pids() {
    ps -ww -u "$(id -u)" -o pid= -o ppid= -o etimes= -o args= 2>/dev/null |
      LC_ALL=C awk -v parent=${sh(access.parent)} '
        ${AWK_DAEMON_MATCHER}
        BEGIN { bb_init_daemon_matcher() }
        {
          up[$1] = $2; age[$1] = $3
          if (index($0, parent) && bb_is_daemon(4, parent)) daemon[$1] = 1
        }
        END { for (pid in up) for (a = up[pid]; a in up; a = up[a]) if (a in daemon) { print age[pid], pid, up[pid]; break } }' |
      sort -k1,1n -k2,2nr
  }
${body}
)
_bb_out=$(bb_box_access) || :
${posixApplyLoaded(project)}`;
}

/**
 * The same on macOS, which has no /proc: `ps -E` prints a process's
 * environment after its arguments. Each variable runs from ` NAME=` to the
 * next ` WORD=`, and ps prints a newline in a value as `\012` and a tab as
 * `\011`, but a backslash as it is. So a value holding a space then `WORD=`,
 * or a backslash then three digits, can read wrongly. Elapsed times read
 * [[DD-]HH:]MM:SS.
 */
function macAccessLoader(access: Access): string {
  const names = accessNames(access);
  const groups = accessGroups(access);
  const project = accessProject(access);
  const hasMachine = names.length > 0 || groups.length > 0;
  const hasProjectVars = Boolean(project && project.names.length > 0);
  const clearLoaded = posixClearAccessLoaded();
  if (!hasMachine && !hasProjectVars) return clearLoaded;
  const encodedGroups = groups.map((group) => group.join(",")).join(" ");
  return String.raw`bb_box_access() (
  PATH="${"$"}{PATH:+${"$"}PATH:}/usr/bin:/bin"
  bb_scan() {
    LC_ALL=en_US.UTF-8 ps -ww -U "$(id -u)" -o pid= -o ppid= -o etime= -o command= 2>/dev/null |
      LC_ALL=C awk -v fallback="$1" -v has_machine=${hasMachine ? "1" : "0"} -v parent=${sh(access.parent)} -v names=${sh(names.join(" "))} -v groups=${sh(encodedGroups)} -v proj_id=${sh(hasProjectVars ? project!.id : "")} -v proj_names=${sh(hasProjectVars ? project!.names.join(" ") : "")} -v marker=${sh(HOLDER_MARK)} -v marker_val=${sh(HOLDER_MARK_VALUE)} '
        ${AWK_DAEMON_MATCHER}
        function secs(t, p, n) { n = split(t, p, /[-:]/); return p[n] + 60 * p[n - 1] + 3600 * p[n - 2] + 86400 * p[n - 3] }
        function decode(s, out, c) {
          while (match(s, /\\[0-3][0-7][0-7]/)) {
            c = substr(s, RSTART + 1, 3)
            out = out substr(s, 1, RSTART - 1) sprintf("%c", substr(c, 1, 1) * 64 + substr(c, 2, 1) * 8 + substr(c, 3, 1))
            s = substr(s, RSTART + RLENGTH)
          }
          return out s
        }
        function quote(s, out, i) {
          while ((i = index(s, q))) { out = out substr(s, 1, i - 1) q "\\" q q; s = substr(s, i + 1) }
          return q out s q
        }
        function emit(k, v) {
          print "_bb_set " k " " quote(decode(v))
        }
        BEGIN {
          bb_init_daemon_matcher(); q = "\047"
          n = split(names, list, " ")
          for (i = 1; i <= n; i++) { wanted[list[i]] = 1; all[++an] = list[i]; in_all[list[i]] = 1 }
          gn = split(groups, glist, " ")
          for (g = 1; g <= gn; g++) {
            gsize[g] = split(glist[g], gm, ",")
            for (j = 1; j <= gsize[g]; j++) {
              gmem[g, j] = gm[j]; wanted[gm[j]] = 1
              if (!(gm[j] in in_all)) { all[++an] = gm[j]; in_all[gm[j]] = 1 }
            }
          }
          pn = split(proj_names, plist, " ")
          for (i = 1; i <= pn; i++) {
            wanted[plist[i]] = 1
            if (!(plist[i] in in_all)) { all[++an] = plist[i]; in_all[plist[i]] = 1 }
          }
        }
        $1 ~ /^[0-9]+$/ {
          up[$1] = $2; age[$1] = secs($3)
          if (index($0, parent) && bb_is_daemon(4, parent)) daemon[$1] = 1
          line = $0; sub(/^ *[0-9]+ +[0-9]+ +[^ ]+ +/, "", line); args[$1] = line
        }
        END {
          for (pid in up) for (a = up[pid]; a in up; a = up[a]) if (a in daemon) { pids = pids (pids == "" ? "" : ",") pid; break }
          if (pids == "") exit ((!has_machine || fallback) ? 0 : 1)
          ps = "LC_ALL=en_US.UTF-8 ps -E -ww -o pid= -o command= -p " pids " 2>/dev/null"
          while ((ps | getline line) > 0) {
            pid = line; sub(/^ */, "", pid); sub(/ .*/, "", pid); sub(/^ *[0-9]+ +/, "", line)
            if (!(pid in args) || substr(line, 1, length(args[pid]) + 1) != args[pid] " ") continue
            seen[pid] = 1
            rest = substr(line, length(args[pid]) + 1); name = ""
            for (;;) {
              value = rest; next_name = ""
              if (match(rest, / [A-Za-z_][A-Za-z0-9_]*=/)) {
                value = substr(rest, 1, RSTART - 1); next_name = substr(rest, RSTART + 1, RLENGTH - 2)
                rest = substr(rest, RSTART + RLENGTH)
              }
              if (name == marker && value == marker_val) holder[pid] = 1
              if (proj_id != "" && name == "BB_PROJECT_ID" && value == proj_id) proj_proc[pid] = 1
              if ((name in wanted) && !((pid, name) in got)) got[pid, name] = value
              if (next_name == "") break
              name = next_name
            }
          }
          close(ps)
          if (has_machine) {
            for (pid in holder)
              if (best_holder == "" || age[pid] < age[best_holder] || (age[pid] == age[best_holder] && pid + 0 > best_holder + 0)) best_holder = pid
            if (best_holder != "") {
              best = best_holder
              for (i = 1; i <= n; i++) if ((best, list[i]) in got) active[best, list[i]] = 1
              for (g = 1; g <= gn; g++) {
                ok = 1
                for (j = 1; j <= gsize[g]; j++) if (!((best, gmem[g, j]) in got) || got[best, gmem[g, j]] == "") { ok = 0; break }
                if (ok) for (j = 1; j <= gsize[g]; j++) active[best, gmem[g, j]] = 1
              }
            } else {
              if (!fallback) exit 1
              for (pid in seen) {
                c = 0
                for (i = 1; i <= n; i++) if ((pid, list[i]) in got) { active[pid, list[i]] = 1; c++ }
                for (g = 1; g <= gn; g++) {
                  ok = 1
                  for (j = 1; j <= gsize[g]; j++) if (!((pid, gmem[g, j]) in got) || got[pid, gmem[g, j]] == "") { ok = 0; break }
                  if (ok) for (j = 1; j <= gsize[g]; j++) if (!((pid, gmem[g, j]) in active)) { active[pid, gmem[g, j]] = 1; c++ }
                }
                if (c > most || (c > 0 && c == most && (age[pid] < age[best] || (age[pid] == age[best] && pid + 0 > best + 0)))) { best = pid; most = c }
              }
            }
            if (best != "") {
              for (i = 1; i <= an; i++) if ((best, all[i]) in active) {
                out_has[all[i]] = 1
                out_val[all[i]] = got[best, all[i]]
              }
            }
          }
          if (proj_id != "" && pn > 0) {
            for (pid in proj_proc) {
              if (pid in holder) continue
              anc = 0; steps = 0
              for (a = up[pid]; a in up && a != pid && ++steps < 64; a = up[a]) {
                if ((a in proj_proc) && !(a in holder)) { anc = 1; break }
              }
              if (anc) continue
              pc = 0
              for (i = 1; i <= pn; i++) if ((pid, plist[i]) in got) pc++
              if (pc == 0) continue
              if (best_proj == "" || age[pid] < age[best_proj] || (age[pid] == age[best_proj] && pid + 0 > best_proj + 0)) best_proj = pid
            }
            if (best_proj != "") {
              for (i = 1; i <= pn; i++) if ((best_proj, plist[i]) in got) {
                out_has[plist[i]] = 1
                out_val[plist[i]] = got[best_proj, plist[i]]
              }
            }
          }
          for (i = 1; i <= an; i++) if (all[i] in out_has) emit(all[i], out_val[all[i]])
        }'
  }
  ${hasMachine ? "bb_scan 0 || bb_scan 1" : "bb_scan 1"}
)
_bb_out=$(bb_box_access) || :
${posixApplyLoaded(project)}`;
}

function validNames(record: Readonly<Record<string, string>> | undefined): string[] {
  return Object.keys(record ?? {})
    .filter((name) => NAME.test(name))
    .sort();
}

/**
 * The file that sets `variables` for commands in the box, and takes the
 * thread's access. Names that are not valid shell names are left out. On Linux, package installs ask nothing, since nobody could
 * answer; a variable of the thread's own can say otherwise.
 */
export function envScript(
  os: GuestOs,
  variables: Readonly<Record<string, string>>,
  access?: Access,
  fallbacks?: Readonly<Record<string, string>>,
): string {
  const names = validNames(variables);
  const explicit = new Set(names);
  const fallbackNames = validNames(fallbacks).filter((name) => !explicit.has(name));
  if (os === "windows") {
    const lines = [
      ...names.map((name) => `$env:${name} = ${ps(variables[name]!)}`),
      ...fallbackNames.map((name) => `if (-not $env:${name}) { $env:${name} = ${ps(fallbacks![name]!)} }`),
    ];
    return `${lines.join("\r\n")}\r\n${access ? windowsAccessLoader(accessNames(access), access.parent, accessGroups(access), accessProject(access)) : ""}`;
  }
  const header = "# Written by bb-box: the thread's environment for commands in this box.\n";
  const defaults = os === "linux" ? "export DEBIAN_FRONTEND=noninteractive\n" : "";
  const lines = [
    ...names.map((name) => `export ${name}=${sh(variables[name]!)}`),
    ...fallbackNames.map((name) => `if [ -z "\${${name}:-}" ]; then export ${name}=${sh(fallbacks![name]!)}; fi`),
  ];
  const loader = !access ? "" : os === "macos" ? macAccessLoader(access) : accessLoader(access);
  return header + defaults + lines.join("\n") + "\n" + loader;
}

/** Sources the env file, unless the shell's command loads it (#100). */
const HOOK_LINE =
  `case "\${BASH_EXECUTION_STRING-}\${ZSH_EXECUTION_STRING-}" in ${sh(LOADS_ENV)}*) ;; ` +
  `*) if [ -r "$HOME/${envFile("linux")}" ]; then . "$HOME/${envFile("linux")}"; fi ;; esac`;

/**
 * The lines an enrolled box's shell startup file starts with, above anything
 * that returns early.
 */
const SHELL_HOOK = `# Added by bb-box: the thread's environment and access, for SSH commands too.
${HOOK_LINE}
`;

/**
 * Prints the startup file without the hook before #100, which loaded the env
 * file in every shell: its two lines and the blank line after them.
 */
const DROP_OLD_HOOK =
  `awk -v a=${sh("# Added by bb-box: the thread's environment and access, for SSH commands too.")} ` +
  `-v b=${sh(`if [ -r "$HOME/${envFile("linux")}" ]; then . "$HOME/${envFile("linux")}"; fi`)} ` +
  `'$0 == a { next } $0 == b { gap = 1; next } gap && $0 == "" { gap = 0; next } { gap = 0; print }'`;

/**
 * Run once a Linux or macOS box is a BB machine, after the env file is
 * written: the shell's startup file sources the env file first, in place of
 * an older hook, git asks gh for GitHub credentials, so both use GH_TOKEN,
 * and git fetches GitHub's SSH URLs over HTTPS, as on the thread's machine.
 * Each rewrite replaces only its own entry: an empty one would match every
 * URL. That file is ~/.bashrc, or ~/.zshenv on macOS, since an SSH command
 * there runs a zsh that is not a login shell, which reads only ~/.zshenv.
 * Prints how long it took in the box, in milliseconds, for the enrolment's
 * log, when the box's date can tell. A Windows box gets git's part (#560).
 * Once it has run to its end, a file named by its own hash says so, and it
 * does nothing again: a warm Mac's fill runs it before the claim, so the
 * claim's enrolment, where it competed with BB's installer, need not.
 */
export function accessSetup(os: GuestOs): string {
  if (os === "windows") return WINDOWS_ACCESS_SETUP;
  const setup = unixAccessSetup(os);
  const done = `"$HOME/.config/bb-box/access-${createHash("sha256").update(setup).digest("hex").slice(0, 12)}"`;
  return `if [ -f ${done} ]; then echo 0; exit 0; fi
${setup.replace(/exit "\$code"\n$/, `[ "$code" -ne 0 ] || { mkdir -p "$HOME/.config/bb-box" && : > ${done}; } || :\nexit "$code"\n`)}`;
}

function unixAccessSetup(os: "linux" | "macos"): string {
  // cp -p gives the new file the old one's mode, which writing it keeps.
  return String.raw`started=$(date +%s%N)
f="$HOME/${os === "macos" ? ".zshenv" : ".bashrc"}"
if ! grep -qsxF ${sh(HOOK_LINE)} "$f"; then
  { [ ! -e "$f" ] || cp -p "$f" "$f.bb-box"; } &&
    { printf '%s\n' ${sh(SHELL_HOOK)} && { [ ! -e "$f" ] || ${DROP_OLD_HOOK} "$f"; }; } > "$f.bb-box" && mv -f "$f.bb-box" "$f"
fi
code=0
if command -v git >/dev/null 2>&1; then
  if command -v gh >/dev/null 2>&1; then
    gh auth setup-git >/dev/null 2>&1 || {
      git config --global --replace-all credential.https://github.com.helper '' &&
        git config --global --add credential.https://github.com.helper '!gh auth git-credential'
    } || code=$?
  fi
  git config --global --replace-all url.https://github.com/.insteadOf git@github.com: '^git@github\.com:$' &&
    git config --global --replace-all url.https://github.com/.insteadOf ssh://git@github.com/ '^ssh://git@github\.com/$' || code=$?
fi
ended=$(date +%s%N)
case "$started$ended" in *[!0-9]* | "") ;; *) echo $(((ended - started) / 1000000)) ;; esac
exit "$code"
`;
}

/** How long the access setup took in the box, from its output: null when it could not tell. */
export function accessSetupMs(stdout: string): number | null {
  const ms = /^(\d+)\n?$/.exec(stdout)?.[1];
  return ms === undefined ? null : Number(ms);
}

/** What the access check exits with. */
export const ACCESS_CHECK_EXITS = { found: 0, waiting: 1, noDaemon: 2 } as const;

/**
 * Run with the env file sourced, once a box's BB daemon connects: whether
 * the box's commands have the thread's access yet. BB starts the workers
 * that carry the variables a moment after its daemon connects. Exits 0 when
 * the env file set every required name, or any name when none is required,
 * 1 while the daemon runs without them, and 2 when nothing runs the
 * daemon's program, so there is nothing to wait for. Null when there are
 * no names.
 */
export function accessCheck(os: GuestOs, access: Access): string | null {
  const names = allListedAccessNames(access);
  if (!names.length || access.required?.length === 0) return null;
  const required = (access.required ?? []).filter((name) => names.includes(name));
  if (os === "windows") return windowsAccessCheck(names, required, access.parent, ACCESS_CHECK_EXITS);
  const set = required.length
    ? required.map((name) => `[ -n "\${${name}:-}" ]`).join(" && ")
    : names.map((name) => `[ -n "\${${name}:-}" ]`).join(" || ");
  return (
    `if ${set}; then exit ${ACCESS_CHECK_EXITS.found}; fi\n` +
    `ps -ww -U "$(id -u)" -o command= 2>/dev/null |\n` +
    `  LC_ALL=C awk -v parent=${sh(access.parent)} '\n` +
    `${AWK_DAEMON_MATCHER}\n` +
    `BEGIN { bb_init_daemon_matcher() }\n` +
    `index($0, parent) && bb_is_daemon(1, parent) { found = 1; exit }\n` +
    `END { exit !found }' && exit ${ACCESS_CHECK_EXITS.waiting}\n` +
    `exit ${ACCESS_CHECK_EXITS.noDaemon}\n`
  );
}

/**
 * Runs the computer-use driver's MCP proxy (015), whose stdin and stdout
 * carry the session. The driver's daemon listens on `socket` in the box's
 * desktop session; the proxy needs nothing from that session. A leading `~/`
 * is the home of the user the command runs as, which on a lent Mac is a new
 * user for each box (047).
 */
export function driverCommand(os: GuestOs, socket: string): string {
  const home = socket.startsWith("~/") ? socket.slice(2) : null;
  if (os === "windows") {
    return `& cua-driver mcp --socket ${home === null ? ps(socket) : `(Join-Path $HOME ${ps(home)})`}`;
  }
  const target = home === null ? sh(socket) : `"$HOME"/${sh(home)}`;
  if (os === "macos") {
    return `cua=/usr/local/bin/cua-driver; [ -x "$cua" ] || cua=cua-driver; exec "$cua" mcp --socket ${target}`;
  }
  return `exec cua-driver mcp --socket ${target}`;
}
