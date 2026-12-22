// The thread's access for commands in a Windows box that is a BB machine
// (#560), as in Linux and macOS boxes: each command takes the named
// variables from the newest process below BB's daemon that has the most of
// them. Windows has no /proc and no `ps -E`, so a small reader reads each
// process's environment block from its PEB, the way Windows' own tools do.
// The env file carries the reader's C# source, packed; the first command
// compiles it once into the box user's local app data, and later commands
// load it, in about 20 ms. Its class is named for its source, so a changed
// reader is compiled afresh. Values never reach the disk.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { DAEMON_INTERPRETERS, NODE_BOOLEAN_OPTIONS, NODE_NON_SCRIPT_OPTIONS, NODE_VALUE_OPTIONS, csharpStringSet } from "./daemon-match.ts";
import { ACCESS_LOADED_VAR, HOLDER_MARK, HOLDER_MARK_VALUE } from "./holder-mark.ts";

/**
 * The reader. Process.GetProcesses lists the processes; each is opened for
 * querying and reading only. A process's parent counts only if it started
 * first, as Windows reuses process IDs. A daemon is a process whose own
 * program holds `parent`, or Node whose script does, with \ read as /. The
 * PEB offsets are those of 64-bit Windows, x64 and arm64 alike.
 */
const SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class @TYPE@ {
  [StructLayout(LayoutKind.Sequential)]
  struct Basic { public IntPtr ExitStatus; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }

  class Proc { public int Pid; public int Parent; public long Created; public IntPtr Handle; public IntPtr Peb; }

  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref Basic info, int length, out int returned);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr info, int length, out int returned);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line, out int count);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);

  // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ
  const int Rights = 0x1010;
  const int CommandLineInformation = 60;

  static Dictionary<int, Proc> Snapshot() {
    var all = new Dictionary<int, Proc>();
    foreach (var process in Process.GetProcesses()) {
      int pid = process.Id;
      process.Dispose();
      IntPtr handle = OpenProcess(Rights, false, pid);
      if (handle == IntPtr.Zero) continue;
      var basic = new Basic();
      int returned;
      long created, exited, kernel, user;
      if (NtQueryInformationProcess(handle, 0, ref basic, Marshal.SizeOf(basic), out returned) != 0 || !GetProcessTimes(handle, out created, out exited, out kernel, out user)) {
        CloseHandle(handle);
        continue;
      }
      all[pid] = new Proc { Pid = pid, Parent = (int)(long)basic.Parent, Created = created, Handle = handle, Peb = basic.Peb };
    }
    return all;
  }

  static void Close(Dictionary<int, Proc> all) {
    foreach (var p in all.Values) CloseHandle(p.Handle);
  }

  static string CommandLine(IntPtr handle) {
    int size = 4096;
    for (int attempt = 0; attempt < 2; attempt++) {
      IntPtr buffer = Marshal.AllocHGlobal(size);
      try {
        int returned;
        if (NtQueryInformationProcess(handle, CommandLineInformation, buffer, size, out returned) == 0) {
          int length = Marshal.ReadInt16(buffer) & 0xFFFF;
          return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), length / 2);
        }
        if (returned <= size) return null;
        size = returned;
      } finally {
        Marshal.FreeHGlobal(buffer);
      }
    }
    return null;
  }

  static readonly HashSet<string> Interpreters = ${csharpStringSet(DAEMON_INTERPRETERS, "OrdinalIgnoreCase")};
  static readonly HashSet<string> NonScriptOptions = ${csharpStringSet(NODE_NON_SCRIPT_OPTIONS, "Ordinal")};
  static readonly HashSet<string> ValueOptions = ${csharpStringSet(NODE_VALUE_OPTIONS, "Ordinal")};
  static readonly HashSet<string> BooleanOptions = ${csharpStringSet(NODE_BOOLEAN_OPTIONS, "Ordinal")};

  static bool MatchesParent(string value, string parent) {
    return value != null && value.Replace('\\', '/').IndexOf(parent, StringComparison.OrdinalIgnoreCase) >= 0;
  }

  static bool IsShortNonScript(string opt) {
    if (opt.Length < 2 || opt[0] != '-' || opt[1] == '-') return false;
    bool nonScript = false;
    for (int i = 1; i < opt.Length; i++) {
      char c = opt[i];
      if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'))) return false;
      if (c == 'e' || c == 'p' || c == 'c' || c == 'i' || c == 'h' || c == 'v') nonScript = true;
    }
    return nonScript;
  }

  public static bool IsDaemonArgs(string[] args, string parent) {
    if (args == null || args.Length < 1) return false;
    if (MatchesParent(args[0], parent)) return true;
    string prog = (args[0] ?? "").Replace('\\', '/');
    int slash = prog.LastIndexOf('/');
    if (slash >= 0) prog = prog.Substring(slash + 1);
    if (!Interpreters.Contains(prog)) return false;
    for (int i = 1; i < args.Length; i++) {
      string arg = args[i] ?? "";
      if (arg == "--") return i + 1 < args.Length && MatchesParent(args[i + 1], parent);
      if (arg == "-") return false;
      if (!arg.StartsWith("-", StringComparison.Ordinal)) return MatchesParent(arg, parent);
      int eq = arg.IndexOf('=');
      string opt = eq >= 0 ? arg.Substring(0, eq) : arg;
      if (opt.StartsWith("--", StringComparison.Ordinal)) opt = opt.Replace('_', '-');
      if (NonScriptOptions.Contains(opt) || IsShortNonScript(opt)) return false;
      if (eq >= 0) continue;
      if (ValueOptions.Contains(opt)) { i++; continue; }
      if (BooleanOptions.Contains(opt) || opt.StartsWith("--no-", StringComparison.Ordinal)) continue;
      if (i + 1 < args.Length) {
        string next = args[i + 1] ?? "";
        if (next.StartsWith("-", StringComparison.Ordinal)) continue;
        if (MatchesParent(next, parent)) return true;
        i++;
      }
    }
    return false;
  }

  static bool IsDaemon(Proc p, string parent, Dictionary<int, bool> known) {
    bool found;
    if (known.TryGetValue(p.Pid, out found)) return found;
    string line = CommandLine(p.Handle);
    int count = 0;
    IntPtr argv = string.IsNullOrWhiteSpace(line) ? IntPtr.Zero : CommandLineToArgvW(line, out count);
    if (argv != IntPtr.Zero) {
      try {
        var args = new string[count];
        for (int i = 0; i < count; i++) args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size)) ?? "";
        found = IsDaemonArgs(args, parent);
      } finally {
        LocalFree(argv);
      }
    }
    known[p.Pid] = found;
    return found;
  }

  static bool BelowDaemon(Proc p, Dictionary<int, Proc> all, string parent, Dictionary<int, bool> known) {
    for (int depth = 0; depth < 64; depth++) {
      Proc up;
      if (!all.TryGetValue(p.Parent, out up) || up.Pid == p.Pid || up.Created > p.Created) return false;
      if (IsDaemon(up, parent, known)) return true;
      p = up;
    }
    return false;
  }

  static IntPtr Pointer(IntPtr handle, IntPtr address) {
    var buffer = new byte[8];
    IntPtr read;
    return ReadProcessMemory(handle, address, buffer, (IntPtr)8, out read) ? (IntPtr)BitConverter.ToInt64(buffer, 0) : IntPtr.Zero;
  }

  static Dictionary<string, string> Environment(Proc p) {
    var vars = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    IntPtr parameters = Pointer(p.Handle, p.Peb + 0x20);
    if (parameters == IntPtr.Zero) return vars;
    IntPtr block = Pointer(p.Handle, parameters + 0x80);
    long size = (long)Pointer(p.Handle, parameters + 0x3F0);
    if (block == IntPtr.Zero || size <= 0 || size > (1 << 22)) return vars;
    var bytes = new byte[size];
    IntPtr read;
    if (!ReadProcessMemory(p.Handle, block, bytes, (IntPtr)size, out read)) return vars;
    foreach (string entry in Encoding.Unicode.GetString(bytes, 0, (int)read).Split('\0')) {
      // Entries such as =C:=C:\ start with =.
      int equals = entry.Length < 2 ? -1 : entry.IndexOf('=', 1);
      if (equals > 0 && !vars.ContainsKey(entry.Substring(0, equals))) vars[entry.Substring(0, equals)] = entry.Substring(equals + 1);
    }
    return vars;
  }

  public static List<string> Collect(Dictionary<string, string> vars, string[] names, string[] groups) {
    var picked = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    var found = new List<string>();
    foreach (string name in names) {
      string value;
      if (vars.TryGetValue(name, out value) && picked.Add(name)) { found.Add(name); found.Add(value); }
    }
    if (groups != null) {
      foreach (string group in groups) {
        if (string.IsNullOrEmpty(group)) continue;
        string[] members = group.Split(',');
        bool allPresent = members.Length > 0;
        foreach (string member in members) {
          string value;
          if (!vars.TryGetValue(member, out value) || string.IsNullOrEmpty(value)) { allPresent = false; break; }
        }
        if (!allPresent) continue;
        foreach (string member in members) {
          if (picked.Add(member)) { found.Add(member); found.Add(vars[member]); }
        }
      }
    }
    return found;
  }

  public static List<string> Merge(List<string> basePairs, List<string> projectPairs) {
    var order = new List<string>();
    var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    for (int i = 0; i < basePairs.Count; i += 2) {
      string k = basePairs[i];
      if (!map.ContainsKey(k)) order.Add(k);
      map[k] = basePairs[i + 1];
    }
    for (int i = 0; i < projectPairs.Count; i += 2) {
      string k = projectPairs[i];
      if (!map.ContainsKey(k)) order.Add(k);
      map[k] = projectPairs[i + 1];
    }
    var merged = new List<string>(order.Count * 2);
    foreach (string k in order) {
      merged.Add(k);
      merged.Add(map[k]);
    }
    return merged;
  }

  public static string[] Read(string parent, string[] names) {
    return Read(parent, names, new string[0], null, new string[0]);
  }

  public static string[] Read(string parent, string[] names, string[] groups) {
    return Read(parent, names, groups, null, new string[0]);
  }

  public static int SelectNewestRoot(int[] allPids, int[] allParents, long[] allCreated, bool[] isProject, bool[] hasValues) {
    var byPid = new Dictionary<int, int>();
    for (int i = 0; i < allPids.Length; i++) byPid[allPids[i]] = i;
    int best = -1;
    for (int i = 0; i < allPids.Length; i++) {
      if (!isProject[i] || !hasValues[i]) continue;
      bool hasAncestor = false;
      int cur = i;
      for (int depth = 0; depth < 64; depth++) {
        int parentIdx;
        if (!byPid.TryGetValue(allParents[cur], out parentIdx) || parentIdx == cur || allCreated[parentIdx] > allCreated[cur]) break;
        if (isProject[parentIdx]) {
          hasAncestor = true;
          break;
        }
        cur = parentIdx;
      }
      if (hasAncestor) continue;
      if (best < 0 || allCreated[i] > allCreated[best] || (allCreated[i] == allCreated[best] && allPids[i] > allPids[best])) best = i;
    }
    return best;
  }

  static string[] ReadOnce(string parent, string[] names, string[] groups, string projectId, string[] projectNames, out bool hasHolder) {
    var all = Snapshot();
    try {
      var known = new Dictionary<int, bool>();
      var best = new List<string>();
      var holder = new List<string>();
      var project = new List<string>();
      var projPids = new HashSet<int>();
      var projValues = new Dictionary<int, List<string>>();
      hasHolder = false;
      bool hasMachine = names.Length > 0 || (groups != null && groups.Length > 0);
      bool hasProjectQuery = !string.IsNullOrEmpty(projectId) && projectNames != null && projectNames.Length > 0;
      bool hasProject = false;
      int most = 0, bestPid = 0, holderPid = 0;
      long newest = 0, newestHolder = 0;
      foreach (var p in all.Values) {
        if (!BelowDaemon(p, all, parent, known)) continue;
        var vars = Environment(p);
        string mark;
        bool isHolder = vars.TryGetValue(${JSON.stringify(HOLDER_MARK)}, out mark) && mark == ${JSON.stringify(HOLDER_MARK_VALUE)};
        if (isHolder) {
          if (!hasMachine) continue;
          if (hasHolder && (p.Created < newestHolder || (p.Created == newestHolder && p.Pid < holderPid))) continue;
          hasHolder = true;
          holder = Collect(vars, names, groups);
          newestHolder = p.Created;
          holderPid = p.Pid;
          continue;
        }
        if (hasProjectQuery) {
          string pidVal;
          if (vars.TryGetValue("BB_PROJECT_ID", out pidVal) && pidVal == projectId) {
            projPids.Add(p.Pid);
            var pFound = Collect(vars, projectNames, null);
            if (pFound.Count > 0) projValues[p.Pid] = pFound;
          }
        }
        if (!hasMachine || hasHolder) continue;
        var found = Collect(vars, names, groups);
        int count = found.Count / 2;
        if (count == 0 || count < most || (count == most && (p.Created < newest || (p.Created == newest && p.Pid < bestPid)))) continue;
        best = found;
        most = count;
        newest = p.Created;
        bestPid = p.Pid;
      }
      if (hasProjectQuery && projValues.Count > 0) {
        int n = all.Count;
        var allPids = new int[n];
        var allParents = new int[n];
        var allCreated = new long[n];
        var isProject = new bool[n];
        var hasValues = new bool[n];
        int idx = 0;
        foreach (var p in all.Values) {
          allPids[idx] = p.Pid;
          allParents[idx] = p.Parent;
          allCreated[idx] = p.Created;
          isProject[idx] = projPids.Contains(p.Pid);
          hasValues[idx] = projValues.ContainsKey(p.Pid);
          idx++;
        }
        int picked = SelectNewestRoot(allPids, allParents, allCreated, isProject, hasValues);
        if (picked >= 0) {
          hasProject = true;
          project = projValues[allPids[picked]];
        }
      }
      var machinePairs = hasMachine ? (hasHolder ? holder : best) : new List<string>();
      return (hasProject ? Merge(machinePairs, project) : machinePairs).ToArray();
    } finally {
      Close(all);
    }
  }

  // The named variables of the newest marked holder below the daemon, or the
  // newest worker with the most of them when no holder is running, overlaid
  // with the project's own variables from the newest agent of that project.
  public static string[] Read(string parent, string[] names, string[] groups, string projectId, string[] projectNames) {
    bool hasMachine = names.Length > 0 || (groups != null && groups.Length > 0);
    bool hasHolder;
    var first = ReadOnce(parent, names, groups, projectId, projectNames, out hasHolder);
    if (!hasMachine || hasHolder) return first;
    return ReadOnce(parent, names, groups, projectId, projectNames, out hasHolder);
  }

  // Whether a process of BB's daemon runs.
  public static bool Daemon(string parent) {
    var all = Snapshot();
    try {
      var known = new Dictionary<int, bool>();
      foreach (var p in all.Values) if (IsDaemon(p, parent, known)) return true;
      return false;
    } finally {
      Close(all);
    }
  }
}
`;

/** The reader's class, named for its source. */
export const READER_TYPE = `BbBoxAccess${createHash("sha256").update(SOURCE).digest("hex").slice(0, 12)}`;

/** The reader's source, as it is compiled. */
export const READER_SOURCE = SOURCE.replace("@TYPE@", READER_TYPE);

const PACKED = gzipSync(Buffer.from(READER_SOURCE, "utf8"), { level: 9 }).toString("base64");

function ps(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Loads the reader, compiling it first if this box has not. Commands that
 * compile it at once each write their own file and the first to finish
 * gives it its name; one that loaded its own uses that. Loading takes .NET
 * calls, not cmdlets, which would load their modules, about 60 ms more.
 */
const LOAD_READER = `if (-not (${ps(READER_TYPE)} -as [type])) {
    $bbDll = [IO.Path]::Combine($env:LOCALAPPDATA, 'bb-box', ${ps(`${READER_TYPE}.dll`)})
    if (-not [IO.File]::Exists($bbDll)) {
      New-Item -ItemType Directory -Force -Path (Split-Path $bbDll) | Out-Null
      $bbZip = [IO.Compression.GZipStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${PACKED}')), [IO.Compression.CompressionMode]::Decompress)
      $bbNew = "$bbDll.$PID.dll"
      Add-Type -TypeDefinition ([IO.StreamReader]::new($bbZip).ReadToEnd()) -OutputAssembly $bbNew -OutputType Library -ErrorAction Stop
      Move-Item -LiteralPath $bbNew -Destination $bbDll -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $bbNew -Force -ErrorAction SilentlyContinue
    }
    if (-not (${ps(READER_TYPE)} -as [type])) { $null = [Reflection.Assembly]::LoadFrom($bbDll) }
  }`;

const WINDOWS_KEEP_NAMES = [
  "Path",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "PSModulePath",
] as const;

const WINDOWS_CLEAR_LOADED = `$bbKeepNames = [Collections.Generic.HashSet[string]]::new([string[]]@(${WINDOWS_KEEP_NAMES.map(ps).join(", ")}), [StringComparer]::OrdinalIgnoreCase)
    $bbPrev = [Environment]::GetEnvironmentVariable(${ps(ACCESS_LOADED_VAR)})
    if ($bbPrev) {
      foreach ($bbName in ($bbPrev -split ' ')) {
        if ($bbName -match '^[A-Za-z_][A-Za-z0-9_]*$' -and -not $bbKeepNames.Contains($bbName)) { [Environment]::SetEnvironmentVariable($bbName, [NullString]::Value) }
      }
      [Environment]::SetEnvironmentVariable(${ps(ACCESS_LOADED_VAR)}, [NullString]::Value)
    }`;

/**
 * The env file's lines that set `names` from BB's daemon's processes, afresh
 * each time it is sourced. Clears names an earlier load exported when they
 * are no longer present. A reader that cannot load or read leaves them
 * as they are, and the command runs on.
 */
export function windowsAccessLoader(
  names: readonly string[],
  parent: string,
  allOf: readonly (readonly string[])[] = [],
  project?: { readonly id: string; readonly names: readonly string[] },
): string {
  const hasProject = Boolean(project?.id && project.names.length > 0);
  if (!names.length && !allOf.length && !hasProject) {
    return `& {\r\n  try {\r\n    ${WINDOWS_CLEAR_LOADED}\r\n  } catch {}\r\n}\r\n`;
  }
  const encodedGroups = allOf.map((group) => ps(group.join(","))).join(", ");
  const call = hasProject
    ? `[${READER_TYPE}]::Read(${ps(parent)}, [string[]]@(${names.map(ps).join(", ")}), [string[]]@(${encodedGroups}), ${ps(project!.id)}, [string[]]@(${project!.names.map(ps).join(", ")}))`
    : allOf.length
      ? `[${READER_TYPE}]::Read(${ps(parent)}, [string[]]@(${names.map(ps).join(", ")}), [string[]]@(${encodedGroups}))`
      : `[${READER_TYPE}]::Read(${ps(parent)}, [string[]]@(${names.map(ps).join(", ")}))`;
  const projArray = (project?.names ?? []).map(ps).join(", ");
  return `& {
  try {
  ${LOAD_READER}
    $bbFound = ${call}
    ${WINDOWS_CLEAR_LOADED}
    $bbKm = -not [string]::IsNullOrEmpty($env:BB_PROJECT_ID) -and ($env:BB_PROJECT_ID -ne ${ps(project?.id ?? "")})
    $bbKp = -not [string]::IsNullOrEmpty($env:BB_PROJECT_ID)
    $bbProjSet = [Collections.Generic.HashSet[string]]::new([string[]]@(${projArray}), [StringComparer]::OrdinalIgnoreCase)
    $bbLoaded = [Collections.Generic.List[string]]::new()
    $bbSeen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    for ($i = 0; $i -lt $bbFound.Length; $i += 2) {
      $bbKey = $bbFound[$i]
      $bbKeep = if ($bbProjSet.Contains($bbKey)) { $bbKp } else { $bbKm }
      if (-not $bbKeep -or [Environment]::GetEnvironmentVariable($bbKey) -eq $null) {
        [Environment]::SetEnvironmentVariable($bbKey, $bbFound[$i + 1])
        if (-not $bbKeepNames.Contains($bbKey) -and $bbSeen.Add($bbKey)) { $bbLoaded.Add($bbKey) }
      }
    }
    if ($bbLoaded.Count -gt 0) {
      [Environment]::SetEnvironmentVariable(${ps(ACCESS_LOADED_VAR)}, ($bbLoaded -join ' '))
    }
  } catch {}
}\r\n`;
}

/**
 * The access check's Windows form: exits `found` once the env file set the
 * required names, or any name when none is required, `waiting` while BB's
 * daemon runs without them, and `noDaemon` when none runs or the reader
 * cannot tell.
 */
export function windowsAccessCheck(names: readonly string[], required: readonly string[], parent: string, exits: { found: number; waiting: number; noDaemon: number }): string {
  const set = (required.length ? required : names).map((name) => `[Environment]::GetEnvironmentVariable(${ps(name)})`).join(required.length ? " -and " : " -or ");
  return `if (${set}) { exit ${exits.found} }
try {
  ${LOAD_READER}
  if ([${READER_TYPE}]::Daemon(${ps(parent)})) { exit ${exits.waiting} }
} catch {}
exit ${exits.noDaemon}
`;
}

/**
 * The access setup's Windows form: git asks gh for GitHub credentials, so
 * both use GH_TOKEN, and fetches GitHub's SSH URLs over HTTPS, as on Linux
 * and macOS. Prints how long it took, in milliseconds.
 */
export const WINDOWS_ACCESS_SETUP = `$bbClock = [Diagnostics.Stopwatch]::StartNew()
$bbCode = 0
if (Get-Command git -ErrorAction SilentlyContinue) {
  if (Get-Command gh -ErrorAction SilentlyContinue) {
    & gh auth setup-git *> $null
    if ($LASTEXITCODE -ne 0) {
      & git config --global --replace-all credential.https://github.com.helper ''
      if ($LASTEXITCODE -eq 0) { & git config --global --add credential.https://github.com.helper '!gh auth git-credential' }
      if ($LASTEXITCODE -ne 0) { $bbCode = $LASTEXITCODE }
    }
  }
  & git config --global --replace-all url.https://github.com/.insteadOf git@github.com: '^git@github\\.com:$'
  if ($LASTEXITCODE -eq 0) { & git config --global --replace-all url.https://github.com/.insteadOf ssh://git@github.com/ '^ssh://git@github\\.com/$' }
  if ($LASTEXITCODE -ne 0) { $bbCode = $LASTEXITCODE }
}
[Console]::Out.Write("$([int]$bbClock.Elapsed.TotalMilliseconds)\`n")
exit $bbCode
`;
