// Scripts for a Windows box over SSH, whose default shell is PowerShell. The
// script goes base64-encoded into a script block, so none of its quotes reach
// the command line, and the command exits as a POSIX shell would: with the
// script's own exit, else the last native command's code when the last
// statement failed, else 1 when it failed, else 0. Progress bars and colours
// are off, and PowerShell's own output is UTF-8.
//
// sshd runs each command in a job that ends all its processes when the
// command exits, so what a script starts with Start-Process, Start-Job or
// `cmd /c start` ends with it. Start-Detached, Windows' nohup, starts a
// command through WMI instead, outside the job, with the script's
// environment variables and directory, and returns its process ID. Its
// output goes to a log file that is the standard output and error of all it
// runs, so a GUI program's output reaches it too (#483).
//
// Stdin is the process's, untouched: native commands and
// [Console]::OpenStandardInput() read it byte for byte, and
// [Console]::In.ReadToEnd() as text. $input is empty.
//
// Windows caps a command line at 32,767 characters. A script whose command
// would not fit goes to a file in the box user's temp directory first, which
// the next command reads, deletes and runs.

import { randomBytes } from "node:crypto";
import { STAGE_STALL_MS, WRITE_STALL_MS, copyStdinToFile } from "./powershell-stdin.ts";

export { STAGE_STALL_MS, WRITE_STALL_MS, copyStdinToFile };

/** The longest command sent on the command line, leaving room for sshd's shell and its arguments. */
export const COMMAND_LIMIT = 32_000;
export const STAGED_PRUNE_MINUTES = 10;
export const NO_DETACH = "# bb-box-no-detach\n";
export const PRUNE_STAGED =
  `Get-ChildItem -File -LiteralPath ([IO.Path]::GetTempPath()) -Filter 'bb-box-*.ps1*' -ErrorAction Ignore|` +
  `Where-Object{$_.Name -cmatch '^bb-box-[0-9a-f]{16}\\.ps1(?:\\.gone)?$' -and $_.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddMinutes(-${STAGED_PRUNE_MINUTES})}|` +
  `ForEach-Object{Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Ignore};`;
const DETACHED_CONNECT_MS = 60_000;

/** $PSStyle is PowerShell 7's; Windows PowerShell has none and no colours. */
const SETTINGS =
  "$ProgressPreference='SilentlyContinue';" +
  "if($PSStyle){$PSStyle.OutputRendering='PlainText'};" +
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);";

/**
 * What a detached command's PowerShell runs once $p names its in-memory named
 * pipe: it connects, reads the caller's environment and command over the pipe,
 * sends an acknowledgement byte, mirrors overrides and removals onto its own
 * environment, and runs the command. Its output goes where the PowerShell's
 * own does: the log.
 */
const DETACHED =
  SETTINGS +
  "& ([scriptblock]::Create((& {param($p)" +
  "$po=[IO.Pipes.PipeOptions]::None;if([Enum]::IsDefined([IO.Pipes.PipeOptions],'CurrentUserOnly')){$po=[IO.Pipes.PipeOptions]::CurrentUserOnly};" +
  "$c=[IO.Pipes.NamedPipeClientStream]::new('.',$p,[IO.Pipes.PipeDirection]::InOut,$po);" +
  `try{$c.Connect(${DETACHED_CONNECT_MS});$r=[IO.BinaryReader]::new($c,[Text.Encoding]::UTF8,$true);` +
  "$k=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase);" +
  "$n=$r.ReadInt32();for($i=0;$i -lt $n;$i++){$a=$r.ReadString();$v=$r.ReadString();$null=$k.Add($a);[Environment]::SetEnvironmentVariable($a,$v)};" +
  "$cmd=$r.ReadString();$c.WriteByte(1);$c.Flush()}finally{$c.Dispose()};" +
  "foreach($v in @([Environment]::GetEnvironmentVariables().Keys)){if($v -and -not $v.StartsWith('=') -and -not $k.Contains($v)){[Environment]::SetEnvironmentVariable($v,[NullString]::Value)}};" +
  "$cmd} $p)))";

/**
 * Start-Detached { <command> } <log>. The command and the caller's exact
 * environment go over a current-user in-memory named pipe, never to disk, and
 * WMI starts the new PowerShell in the script's directory, through cmd, whose
 * `> log 2>&1` makes the log, or NUL, its standard output and error (#483).
 * What the command runs inherits that file, not a pipe: PowerShell does not
 * wait for a GUI program, such as an Electron app, and a pipe would close
 * under it with its output lost. It returns the PowerShell's process ID, not
 * cmd's. $q is a double quote, which the command line cannot carry. cmd's
 * console starts hidden: in the desktop session it was a window over the
 * desktop for as long as the command ran (#916). A GUI program the command
 * starts shows as usual.
 */
const DETACH =
  "function Start-Detached{param([Parameter(Mandatory)][string]$Command,[string]$Log);" +
  "$p='bb-box-'+[guid]::NewGuid().ToString('n');" +
  "$o=if($Log){$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Log)}else{'NUL'};" +
  "$m=[IO.MemoryStream]::new();$bw=[IO.BinaryWriter]::new($m,[Text.Encoding]::UTF8,$true);" +
  "$ev=@(Get-ChildItem env:);$bw.Write([int]$ev.Count);" +
  "foreach($v in $ev){$bw.Write([string]$v.Name);$bw.Write([string]$v.Value)};" +
  "$bw.Write($Command);$bw.Flush();$d=$m.ToArray();$bw.Dispose();$m.Dispose();" +
  "$po=[IO.Pipes.PipeOptions]::Asynchronous;if([Enum]::IsDefined([IO.Pipes.PipeOptions],'CurrentUserOnly')){$po=$po -bor [IO.Pipes.PipeOptions]::CurrentUserOnly};" +
  "$s=[IO.Pipes.NamedPipeServerStream]::new($p,[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,$po);" +
  "try{$w=$s.WaitForConnectionAsync();" +
  `$b='$p='''+$p+''';${DETACHED.replaceAll("'", "''")}';` +
  "$q=[char]34;$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{" +
  "CommandLine=$q+$env:ComSpec+$q+' /d /s /c '+$q+$q+[Environment]::ProcessPath+$q+' -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($b))+' >'+$q+$o+$q+' 2>&1'+$q;" +
  "CurrentDirectory=(Get-Location -PSProvider FileSystem).ProviderPath;ProcessStartupInformation=(New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0})};" +
  "if($r.ReturnValue){throw ('Cannot start the command: Win32_Process Create returned '+$r.ReturnValue)};" +
  `$exited=$false;$sw=[Diagnostics.Stopwatch]::StartNew();while(-not $w.IsCompleted -and $sw.ElapsedMilliseconds -lt ${DETACHED_CONNECT_MS}){if(-not (Get-Process -Id $r.ProcessId -ErrorAction Ignore)){$exited=$true;break};$null=$w.Wait(50)};` +
  `if(-not $w.IsCompleted){$why=if($exited){'its process ended before it connected'}else{'its process did not connect within ${DETACHED_CONNECT_MS / 1000} s'};throw ('Cannot start the command: '+$why+'. Its log is '+$o+'.')};` +
  "$w.GetAwaiter().GetResult();$s.Write($d,0,$d.Length);$s.Flush();$null=$s.ReadByte()}finally{$s.Dispose()};" +
  "$n=[IO.Path]::GetFileName([Environment]::ProcessPath);$pid0=$null;" +
  "for($i=0;-not $pid0 -and $i -lt 50;$i++){$pid0=(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$r.ProcessId+' and Name='+[char]39+$n+[char]39)).ProcessId|Select-Object -First 1;if(-not $pid0){Start-Sleep -Milliseconds 100}};" +
  "if($pid0){$pid0}else{$r.ProcessId}};";

export const PRELUDE = `${SETTINGS}${DETACH}$global:LASTEXITCODE=0;`;
const OUTER_PRELUDE = `${SETTINGS}$global:LASTEXITCODE=0;`;

/** Runs in the script's own scope after its last statement, where $? is that statement's. */
const TRAILER = "if(-not $?){if($LASTEXITCODE){exit $LASTEXITCODE};exit 1}";

function block(source: string, detach = true): string {
  return `${detach ? PRELUDE : OUTER_PRELUDE}& ([scriptblock]::Create(${source}));exit 0`;
}

/** The script with what reads its exit, as the box runs it. */
export function scriptText(script: string): string {
  const body = script.startsWith(NO_DETACH) ? script.slice(NO_DETACH.length) : script;
  return `${body}\n${TRAILER}`;
}

/** The command that runs `script`, which may be longer than COMMAND_LIMIT. */
export function powershellCommand(script: string): string {
  const detach = !script.startsWith(NO_DETACH);
  const encoded = Buffer.from(scriptText(script), "utf8").toString("base64");
  return block(`[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`, detach);
}

/** A name for a staged script, in the box user's temp directory. */
export function stagedName(): string {
  return `bb-box-${randomBytes(8).toString("hex")}.ps1`;
}

function stagedPath(name: string): string {
  return `$p=Join-Path ([IO.Path]::GetTempPath()) '${name}';`;
}

/** Writes stdin, the bytes of scriptText, to the staged script `name`. */
export function stageCommand(name: string, bytes: number, stallMs: number = STAGE_STALL_MS): string {
  const cleanup = "if($f){Remove-Item -LiteralPath $p -Force -ErrorAction Ignore};Remove-Item -LiteralPath ($p+'.gone') -Force -ErrorAction Ignore";
  const markCheck = "$m=$p+'.gone';if(Test-Path -LiteralPath $m){Remove-Item -LiteralPath $p,$m -Force -ErrorAction Ignore}";
  return `${stagedPath(name)}${copyStdinToFile("$p", bytes, stallMs, "bb-box: the command did not run: ", cleanup)};${markCheck};${PRUNE_STAGED}`;
}

export function removeStagedCommand(names: string | readonly string[]): string {
  const list = (typeof names === "string" ? [names] : names).map(literal).join(",");
  return (
    `$t=[IO.Path]::GetTempPath();foreach($n in @(${list})){` +
    "$p=Join-Path $t $n;$m=$p+'.gone';[IO.File]::WriteAllBytes($m,[byte[]]@());" +
    "if(Test-Path -LiteralPath $p){try{Remove-Item -LiteralPath $p -Force -ErrorAction Stop;Remove-Item -LiteralPath $m -Force -ErrorAction Ignore}catch{}}}"
  );
}

/** Reads the staged script `name`, deletes it and runs it. */
export function stagedCommand(name: string, detach = true): string {
  return (
    `${stagedPath(name)}` +
    `try{$s=[IO.File]::ReadAllText($p,[Text.Encoding]::UTF8)}catch{[Console]::Error.WriteLine('bb-box: the command did not run: '+$_.Exception.Message);exit 1};` +
    `Remove-Item -LiteralPath $p -ErrorAction Ignore;${block("$s", detach)}`
  );
}

function literal(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/**
 * Runs `body` once $p is `path` as PowerShell resolves it: a relative path,
 * or one starting with ~, is under the box user's home, where sshd starts
 * the shell. A failure exits 1 with the reason, not PowerShell's wrapper.
 */
function onFile(path: string, body: string): string {
  return (
    `try{$p=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(${literal(path)});` +
    `if([IO.Directory]::Exists($p)){throw ($p+' is a directory.')};${body}}` +
    "catch{$e=$_.Exception;if($e.InnerException){$e=$e.InnerException};[Console]::Error.WriteLine($e.Message);exit 1}"
  );
}

/** Writes stdin, byte for byte, to `path`, creating parent directories. */
export function writeFileScript(path: string, bytes: number, stallMs: number = WRITE_STALL_MS): string {
  return onFile(
    path,
    "$null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p));" +
      copyStdinToFile("$p", bytes, stallMs, "bb-box: writing the file did not finish: "),
  );
}

/** Prints the file's SHA-256 in lower-case hex and its size in bytes, as "<sha256> <bytes>" (#492). */
const PRINT_HASH = "[Console]::Out.Write((Get-FileHash -Algorithm SHA256 -LiteralPath $t).Hash.ToLower()+' '+(Get-Item -LiteralPath $t).Length)";

export function writeFileSummedScript(path: string, bytes: number, stallMs: number = WRITE_STALL_MS): string {
  return onFile(
    path,
    "$null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p));" +
      `${copyStdinToFile("$p", bytes, stallMs, "bb-box: writing the file did not finish: ")};$t=$p;${PRINT_HASH}`,
  );
}

export function readFileSummedScript(path: string): string {
  return onFile(
    path,
    "$f=[IO.FileStream]::new($p,'Open','Read','ReadWrite, Delete');$o=[Console]::OpenStandardOutput();" +
      "try{$f.CopyTo($o)}finally{$f.Close()};" +
      "$b=[Text.Encoding]::ASCII.GetBytes([char]10+(Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower()+' '+(Get-Item -LiteralPath $p).Length);" +
      "$o.Write($b,0,$b.Length);$o.Flush()",
  );
}

export function splitSummedRead(output: Buffer): { readonly data: Buffer; readonly sum: { readonly bytes: number; readonly sha256: string } } | null {
  const tail = output.subarray(Math.max(0, output.length - 96)).toString("latin1");
  const match = /\n([0-9a-f]{64}) (\d+)$/.exec(tail);
  if (!match) return null;
  return { data: output.subarray(0, output.length - match[0].length), sum: { sha256: match[1]!, bytes: Number(match[2]) } };
}

/** Prints `path`'s SHA-256 and size (#492). */
export function hashFileScript(path: string): string {
  return onFile(path, `if(-not [IO.File]::Exists($p)){throw ($p+' is not a file.')};$t=$p;${PRINT_HASH}`);
}

/** Writes stdin to `path`'s part file, creating parent directories, and prints the part's SHA-256 and size (#492). */
export function writePartScript(path: string): string {
  return onFile(
    path,
    "$t=$p+'.bb-box-part';$null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p));" +
      `$f=[IO.File]::Create($t);try{[Console]::OpenStandardInput().CopyTo($f)}finally{$f.Close()};${PRINT_HASH}`,
  );
}

/** Puts `path`'s part file in its place, over any file there, or removes it when not `keep` (#492). */
export function settlePartScript(path: string, keep: boolean): string {
  return onFile(path, keep ? "[IO.File]::Move($p+'.bb-box-part',$p,$true)" : "[IO.File]::Delete($p+'.bb-box-part')");
}

/** Writes `path` to stdout, byte for byte. A file another process is writing can be read too. */
export function readFileScript(path: string): string {
  return onFile(
    path,
    "$f=[IO.FileStream]::new($p,'Open','Read','ReadWrite, Delete');" +
      "try{$o=[Console]::OpenStandardOutput();$f.CopyTo($o);$o.Flush()}finally{$f.Close()}",
  );
}

/**
 * What a desktop command exits with when the box user is not logged in to
 * the desktop, and on a Mac when sudo does not allow the wrapper: sysexits'
 * EX_UNAVAILABLE and EX_NOPERM.
 */
export const DESKTOP_EXITS = { noSession: 69, refused: 77 } as const;

/**
 * Puts a script in the box user's desktop session (039), for core's desktop
 * commands and a backend's own: a one-off scheduled task with the user's
 * interactive logon, made through Task Scheduler's COM API, which needs no
 * module loaded. The task runs at the
 * limited run level, as an app the user opens does. It runs a batch file in
 * a headless console, so no window shows, and the batch file runs the
 * command's PowerShell with its stdin, stdout and stderr in files, then
 * writes its exit status to another. This waits for that file, passes the
 * output on and deletes the task. What the command opened stays open, but at
 * `timeoutMs` the command and everything it started end. Task Scheduler
 * leaves the task of a user who is not logged on as it was, with the result
 * SCHED_S_TASK_HAS_NOT_RUN.
 *
 * What Task Scheduler says of a task just run lags: it can say the task is
 * neither running nor queued, with a result of 0, before it starts, longer
 * on a busy VM. Windows on a Mac failed its enrolment so, and with a busy
 * CPU 3 of 15 desktop commands did (the desktop sweep). So the batch file
 * first writes a file that says it started, and the command is taken to
 * have ended only once it started and Task Scheduler says it ended, for a
 * second without its exit status; to have found no session only after
 * UNSTARTED_GRACE_MS without starting, saying it has not run; and to have
 * failed to start after UNSTARTED_LIMIT_MS.
 */
/** How long a desktop command's task may not start, saying it has not run, before no desktop session is taken to be why. */
const UNSTARTED_GRACE_MS = 5_000;
/** How long a desktop command's task may take to start at all. */
const UNSTARTED_LIMIT_MS = 60_000;

export function carryingScript(variable: string, scriptFile: string): string {
  return `('${variable}=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('''+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${variable}))+'''));'+${scriptFile})`;
}

export function desktopScript(script: string, timeoutMs: number | undefined, carried?: string, stdinBytes?: number): string {
  const timeout =
    timeoutMs === undefined
      ? ""
      : String.raw`  elseif ($bbClock.ElapsedMilliseconds -ge ${timeoutMs}) {
    $bbKill = @(Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%$bbId%'" | ForEach-Object { '/PID'; $_.ProcessId })
    if ($bbKill) { taskkill /F /T @bbKill *> $null }
    $bbExit = 1
  }
`;
  const writeStdin =
    stdinBytes === 0
      ? String.raw`[IO.File]::WriteAllBytes("$bbDir\in", [byte[]]@())`
      : stdinBytes !== undefined && stdinBytes > 0
        ? copyStdinToFile('"$bbDir\\in"', stdinBytes, STAGE_STALL_MS, "bb-box: the command did not run: ", "Remove-Item -Recurse -Force -LiteralPath $bbDir -ErrorAction Ignore")
        : String.raw`$bbFile = [IO.File]::Create("$bbDir\in")
[Console]::OpenStandardInput().CopyTo($bbFile)
$bbFile.Close()`;
  return String.raw`$ErrorActionPreference = 'Stop'
$bbId = 'bb-box-' + [guid]::NewGuid().ToString('n')
$bbDir = Join-Path ([IO.Path]::GetTempPath()) $bbId
New-Item -ItemType Directory -Path $bbDir | Out-Null
${writeStdin}
Set-Content -LiteralPath "$bbDir\run.ps1" -Value ${carried === undefined ? literal(powershellCommand(script)) : carryingScript(carried, literal(powershellCommand(script)))}
Set-Content -LiteralPath "$bbDir\run.cmd" -Value @(
  ('@type nul >"' + $bbDir + '\started"'),
  ('@"' + [Environment]::ProcessPath + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $bbDir + '\run.ps1" <"' + $bbDir + '\in" >"' + $bbDir + '\out" 2>"' + $bbDir + '\err"'),
  ('@>"' + $bbDir + '\code.tmp" echo %errorlevel%'),
  ('@move /y "' + $bbDir + '\code.tmp" "' + $bbDir + '\code" >nul'))
$bbService = New-Object -ComObject Schedule.Service
$bbService.Connect()
$bbFolder = $bbService.GetFolder('\')
$bbTask = $bbService.NewTask(0)
$bbTask.Principal.UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$bbTask.Principal.LogonType = 3
$bbTask.Settings.DisallowStartIfOnBatteries = $false
$bbTask.Settings.StopIfGoingOnBatteries = $false
$bbAction = $bbTask.Actions.Create(0)
$bbAction.Path = "$env:WINDIR\System32\conhost.exe"
$bbAction.Arguments = '--headless "' + $env:WINDIR + '\System32\cmd.exe" /d /c "' + $bbDir + '\run.cmd"'
$bbAction.WorkingDirectory = $HOME
$bbRegistered = $bbFolder.RegisterTaskDefinition($bbId, $bbTask, 6, $null, $null, 3)
$null = $bbRegistered.Run($null)
$bbClock = [Diagnostics.Stopwatch]::StartNew()
$bbExit = $null
$bbEnded = $null
while ($null -eq $bbExit) {
  $bbStarted = Test-Path -LiteralPath "$bbDir\started"
  if (Test-Path -LiteralPath "$bbDir\code") { $bbExit = [int](Get-Content -LiteralPath "$bbDir\code" -Raw).Trim() }
  elseif (-not $bbStarted -and $bbRegistered.LastTaskResult -eq 0x41303 -and $bbRegistered.State -ne 2 -and $bbClock.ElapsedMilliseconds -ge ${UNSTARTED_GRACE_MS}) {
    [Console]::Error.WriteLine("bb-box: there is no desktop session to join: $([Environment]::UserName) is not logged in to the desktop.")
    $bbExit = ${DESKTOP_EXITS.noSession}
  }
  elseif (-not $bbStarted -and $bbClock.ElapsedMilliseconds -ge ${UNSTARTED_LIMIT_MS}) {
    [Console]::Error.WriteLine('bb-box: the desktop command did not start. Task Scheduler gave {0:x}.' -f $bbRegistered.LastTaskResult)
    $bbExit = 1
  }
  elseif ($bbStarted -and $bbRegistered.State -ne 4 -and $bbRegistered.LastTaskResult -ne 0x41301) {
    # Ended, by Task Scheduler's word: the exit status may still be on its way, so it has a moment.
    if ($null -eq $bbEnded) { $bbEnded = $bbClock.ElapsedMilliseconds; Start-Sleep -Milliseconds 50 }
    elseif ($bbClock.ElapsedMilliseconds - $bbEnded -ge 1000) {
      [Console]::Error.WriteLine('bb-box: the desktop command ended without an exit status. Task Scheduler gave {0:x}.' -f $bbRegistered.LastTaskResult)
      $bbExit = 1
    }
    else { Start-Sleep -Milliseconds 50 }
  }
${timeout}  else { Start-Sleep -Milliseconds 50 }
}
$bbFolder.DeleteTask($bbId, 0)
foreach ($bbOutput in ('out', [Console]::OpenStandardOutput()), ('err', [Console]::OpenStandardError())) {
  if (-not (Test-Path -LiteralPath "$bbDir\$($bbOutput[0])")) { continue }
  $bbFile = [IO.FileStream]::new("$bbDir\$($bbOutput[0])", 'Open', 'Read', 'ReadWrite, Delete')
  $bbFile.CopyTo($bbOutput[1])
  $bbOutput[1].Flush()
  $bbFile.Close()
}
Remove-Item -LiteralPath $bbDir -Recurse -Force -ErrorAction Ignore
exit $bbExit
`;
}
