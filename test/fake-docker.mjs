#!/usr/bin/env node
// A stand-in for the docker CLI in tests, for the commands the Docker
// backend runs. Its daemon's state is under $FAKE_DOCKER_ROOT:
//
// - host.json: what `docker info` says, and switches: down (the daemon does
//   not answer), failStart (a container stops as it starts), neverReady
//   (a container never writes its ready file) and failUpdate (an update
//   fails with that message, and changes nothing).
// - images.json: each image and its labels. image-ids.json: each image's ID,
//   which a tag shares; an image without one has an ID of its name's.
//   networks.json: each network and its labels.
// - containers/<name>/: a container. config.json is what `container inspect`
//   prints; home/ is the box user's home, run/ is /run, var-lib/ is /var/lib
//   and libexec/ is /usr/local/libexec.
//
// `docker exec` runs the command on the test machine as the real user, in the
// container's home, with /home/box, /etc/environment, /run/bb-box/,
// /var/lib/bb-box/, /usr/share/bb-box/ and /usr/local/libexec/bb-box/ in its arguments made the
// container's own, in
// the test process's group of fakes, through the command line $FAKE_GROUP
// holds, so what it starts ends with the test process, though a timeout kills
// only this (#320). Every call is logged to log, one JSON array per line.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownedFoldersEnv, pathWithHostStubs, refusalForRealHostTools } from "./host-stubs.mjs";

const root = process.env.FAKE_DOCKER_ROOT;
if (!root) {
  process.stderr.write("FAKE_DOCKER_ROOT is not set\n");
  process.exit(2);
}
mkdirSync(join(root, "containers"), { recursive: true });
let args = process.argv.slice(2);
appendFileSync(join(root, "log"), `${JSON.stringify(args)}\n`);
if (args[0] === "-H") args = args.slice(2);

const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};
const read = (file, fallback) => (existsSync(join(root, file)) ? JSON.parse(readFileSync(join(root, file), "utf8")) : fallback);
const writeWhole = (path, text) => {
  const partial = `${path}.${process.pid}.partial`;
  writeFileSync(partial, text);
  renameSync(partial, path);
};
const write = (file, value) => writeWhole(join(root, file), JSON.stringify(value, null, 2));
const host = read("host.json", {});
const dir = (name) => join(root, "containers", name);
const names = () => readdirSync(join(root, "containers")).filter((name) => existsSync(join(dir(name), "config.json")));
const load = (name) => JSON.parse(readFileSync(join(dir(name), "config.json"), "utf8"));
const save = (container) => writeWhole(join(dir(container.Name.slice(1)), "config.json"), JSON.stringify(container, null, 2));
/** A container by name, full ID or ID prefix of 12 or more. */
const find = (ref) => names().map(load).find((container) => container.Name === `/${ref}` || (ref.length >= 12 && container.Id.startsWith(ref))) ?? null;
const MiB = 1024 * 1024;
const IDENTITY_TOOL = "/usr/local/sbin/bb-box-identity";
const FORK_HOLD_SCRIPT = fileURLToPath(new URL("../setup/docker/fork-hold", import.meta.url));
const IMAGE_HOLDS_FORKS = "bbbox.fork-hold";
const SERVICES_LOG = join(root, "services.log");
const HOLD_PID = "fork-hold.pid";
const identityRoot = (name) => join(dir(name), "identity");
const imageIdentityRoot = (image) => join(root, "image-identities", createHash("sha256").update(image).digest("hex"));
const identityToolIn = (rootDir) => join(rootDir, IDENTITY_TOOL.slice(1));
const identityEnv = (name, container) => ({
  PATH: pathWithHostStubs(root, [join(root, "identity-bin")], process.env.PATH),
  ...ownedFoldersEnv([root], join(root, "tmp")),
  BBBOX_IDENTITY_ROOT: identityRoot(name),
  BBBOX_IDENTITY_NIC_WAIT_SECONDS: "0",
  BBBOX_IDENTITY_SETTLE_SECONDS: "0",
  FAKE_ADDRESS: Object.values(container.NetworkSettings?.Networks ?? {})[0]?.IPAddress ?? "",
  FAKE_ALSO_HOLDS: host.guestAlsoHolds ?? "",
});
const envValue = (container, key) => (container.Config.Env ?? []).find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";

if (host.down && args[0] !== "--version") {
  fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
}

function info() {
  const gpus = host.gpus ?? [];
  console.log(
    JSON.stringify({
      ID: host.daemonId ?? `fake-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`,
      Name: host.name ?? "fake-docker",
      DockerRootDir: host.rootDir ?? "/var/lib/docker",
      ServerVersion: "29.0.0",
      SystemTime: host.systemTime ?? new Date().toISOString(),
      OperatingSystem: host.operatingSystem ?? "Ubuntu 24.04 LTS",
      OSType: host.osType ?? "linux",
      KernelVersion: host.kernelVersion ?? "6.8.0-generic",
      Architecture: host.arch ?? "x86_64",
      NCPU: hostCpus().length,
      MemTotal: (host.memoryMiB ?? 65536) * MiB,
      SecurityOptions: ["name=seccomp,profile=builtin", "name=cgroupns", ...(host.apparmor ? ["name=apparmor"] : []), ...(host.rootless ? ["name=rootless"] : [])],
      CpuCfsQuota: host.cpuLimit ?? true,
      MemoryLimit: host.memoryLimit ?? true,
      CPUSet: host.cpuset ?? true,
      DiscoveredDevices: gpus.length || host.allGpus ? [{ Source: "cdi", ID: "nvidia.com/gpu=all" }, ...gpus.map((id) => ({ Source: "cdi", ID: id }))] : null,
    }),
  );
}

function cpusOf(list) {
  return list.split(",").flatMap((part) => {
    const [first, last = first] = part.split("-").map(Number);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
}

function hostCpus() {
  return host.cpuList ? cpusOf(host.cpuList) : Array.from({ length: host.cpus ?? 16 }, (_, cpu) => cpu);
}

function checkCpus(list) {
  if (list === undefined) return;
  if (!(host.cpuset ?? true)) fail("Error response from daemon: Your kernel does not support cpuset in the cgroup.");
  const daemonList = host.daemonCpuList ?? host.cpuList;
  const available = daemonList ? cpusOf(daemonList) : hostCpus();
  if (cpusOf(list).some((cpu) => !available.includes(cpu))) fail(`Error response from daemon: Requested CPUs are not available - requested ${list}, available: ${daemonList ?? `0-${available.length - 1}`}`);
}

function mountOf(spec) {
  const fields = Object.fromEntries(spec.split(",").map((field) => (field.includes("=") ? field.split("=") : [field, true])));
  return {
    Type: fields.type,
    ...(fields.type === "volume" ? { Name: fields.source } : {}),
    Source: fields.source,
    Target: fields.target,
    ReadOnly: fields.readonly === true,
    ...(fields["volume-nocopy"] === true || fields["volume-nocopy"] === "true" ? { NoCopy: true } : {}),
  };
}

function checkMounts(mounts) {
  for (const mount of mounts) {
    if (mount.Source.startsWith("/var/lib/lxcfs") && !host.lxcfs) fail(`Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${mount.Source}`);
  }
}

function hostCards() {
  if (host.cards) return host.cards;
  return (host.gpus ?? []).map((device, at) => {
    const uuid = /=GPU-([0-9a-f-]{36})$/i.exec(device)?.[1];
    const named = /=(\d+)$/.exec(device)?.[1];
    const index = named === undefined ? at : Number(named);
    return { index, uuid: (uuid ?? `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`).toLowerCase(), name: "NVIDIA Fake Card", totalMiB: 24576, freeMiB: 24000, device };
  });
}

function cardsGiven(devices, privileged) {
  const cards = hostCards();
  if (privileged || devices.includes("nvidia.com/gpu=all")) return cards;
  return cards.filter((card) => devices.includes(card.device ?? `nvidia.com/gpu=GPU-${card.uuid}`) || devices.includes(`nvidia.com/gpu=${card.index}`));
}

function probeCards(devices) {
  if (host.probeFails) fail(host.probeFails, 125);
  for (const card of cardsGiven(devices, false)) console.log(`${card.index}, GPU-${card.uuid}, ${card.name}, ${card.totalMiB}, ${card.freeMiB}`);
}

const COPY_INTO = "bbbox.snapshot.copy-into";
const COPY_LANDING = "copy-landing.json";
const COPY_MAY_LAND = "copy-may-land";
const COPY_LANDED = "copy-landed";

function copyVolumes(rest) {
  return {
    source: rest.find((arg) => arg.endsWith(":/from:ro"))?.split(":")[0],
    target: rest.find((arg) => arg.endsWith(":/to"))?.split(":")[0],
  };
}

function copyNameOf(rest) {
  return rest.includes("--name") ? rest[rest.indexOf("--name") + 1] : `copy-${randomBytes(4).toString("hex")}`;
}

function registerCopyContainer(rest, status) {
  const { source, target } = copyVolumes(rest);
  const name = copyNameOf(rest);
  if (find(name)) fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.`, 125);
  const labels = Object.fromEntries(rest.flatMap((arg, i) => (rest[i - 1] === "--label" ? [arg.split(/=(.*)/s).slice(0, 2)] : [])));
  const volumes = read("volumes.json", {});
  for (const volume of [source, target]) if (!(volume in volumes)) volumes[volume] = { Name: volume, Labels: null, Anonymous: false };
  write("volumes.json", volumes);
  mkdirSync(dir(name), { recursive: true });
  const container = {
    Id: randomBytes(32).toString("hex"),
    Created: host.systemTime ?? new Date().toISOString(),
    Name: `/${name}`,
    Image: "copy",
    Config: { Labels: labels, Env: [] },
    State: { Status: status, Running: status === "running", Paused: false, ExitCode: 0 },
    HostConfig: { AutoRemove: rest.includes("--rm"), Mounts: [{ Type: "volume", Name: source, Source: "", Target: "/from", ReadOnly: true }, { Type: "volume", Name: target, Source: "", Target: "/to", ReadOnly: false }] },
    NetworkSettings: { Networks: {} },
  };
  save(container);
  return container;
}

function engineFinishesTheCreateLater(rest) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { detached: true, stdio: "ignore", env: { ...process.env, FAKE_DOCKER_FINISHES_CREATE: "1" } }).unref();
  waitFor(join(root, COPY_LANDED));
  return find(copyNameOf(rest)) ?? fail(`Error response from daemon: No such container: ${copyNameOf(rest)}`);
}

function finishTheCreateOnceAllowed(rest) {
  write(COPY_LANDING, { target: copyVolumes(rest).target, engine: process.pid });
  waitFor(join(root, COPY_MAY_LAND));
  registerCopyContainer(rest, "created");
  writeFileSync(join(root, COPY_LANDED), "");
}

function copyContainer(rest, status) {
  if (process.env.FAKE_DOCKER_FINISHES_CREATE) {
    finishTheCreateOnceAllowed(rest);
    process.exit(0);
  }
  return host.restoreCopyLandsLate ? engineFinishesTheCreateLater(rest) : registerCopyContainer(rest, status);
}

function letALateCopyLandAfterRemoving(volume) {
  if (read(COPY_LANDING, null)?.target === volume) writeFileSync(join(root, COPY_MAY_LAND), "");
}

function createCopy(rest) {
  console.log(copyContainer(rest, "created").Id);
}

function endTheCopy(found, exitCode) {
  if (found.HostConfig.AutoRemove) return rmSync(dir(found.Name.slice(1)), { recursive: true, force: true });
  found.State = { Status: "exited", Running: false, Paused: false, ExitCode: exitCode };
  save(found);
}

function runCopy(found) {
  const name = found.Name.slice(1);
  const source = found.HostConfig.Mounts.find((mount) => mount.Target === "/from").Name;
  const target = found.HostConfig.Mounts.find((mount) => mount.Target === "/to").Name;
  const restoring = source.startsWith("bbbox-snapshot-");
  found.State = { Status: "running", Running: true, Paused: false, ExitCode: 0 };
  save(found);
  if (host.holdRestoreCopy && restoring) waitFor(host.holdRestoreCopy);
  if (!existsSync(join(dir(name), "config.json"))) fail("The copy's container was removed while it ran", 137);
  endTheCopy(found, host.failRestoreCopy && restoring ? 1 : 0);
  if (host.failRestoreCopy && restoring) fail("Restore copy failed");
  const volumes = read("volumes.json", {});
  if (!volumes[source] || !volumes[target]) fail("Snapshot copy has a missing volume");
  volumes[target].Files = structuredClone(volumes[source].Files ?? {});
  write("volumes.json", volumes);
}

function securityOptions(rest, subcommand = "create") {
  const footer = `\n\nRun 'docker ${subcommand} --help' for more information`;
  return rest.flatMap((arg, index) => {
    if (rest[index - 1] !== "--security-opt") return [];
    if (!arg.startsWith("seccomp=")) return [arg];
    const path = arg.slice("seccomp=".length);
    let json;
    try {
      json = readFileSync(path, "utf8");
    } catch (error) {
      fail(`docker: opening seccomp profile (${path}) failed: ${error.message}${footer}`, 125);
    }
    try {
      JSON.parse(json);
      let quoted = false;
      let offset = 0;
      let compact = "";
      for (const { 0: token, index } of json.matchAll(/"|\\.|[ \t\r\n]+/g)) {
        if (token === '"') quoted = !quoted;
        else if (!quoted && !token.startsWith("\\")) {
          compact += json.slice(offset, index);
          offset = index + token.length;
        }
      }
      return ["seccomp=" + compact + json.slice(offset)];
    } catch (error) {
      fail(`docker: compacting json for seccomp profile (${path}) failed: ${error.message}${footer}`, 125);
    }
  });
}

function sandboxProbe([, script, marker, profile, mode], options, runMeta = null) {
  let probeName = null;
  if (runMeta?.name) {
    probeName = runMeta.name;
    mkdirSync(dir(probeName), { recursive: true });
    save({
      Id: randomBytes(32).toString("hex"),
      Created: host.systemTime ?? new Date().toISOString(),
      Name: `/${probeName}`,
      Image: runMeta.image,
      Config: { Labels: runMeta.labels, Env: [] },
      State: { Status: "running", Running: true, ExitCode: 0 },
      HostConfig: { AutoRemove: runMeta.autoRemove, Privileged: false, NanoCpus: 0, Memory: 0, CpusetCpus: "", SecurityOpt: options },
      NetworkSettings: { Networks: {} },
    });
  }
  if (host.sandboxHangMode === mode) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  }
  const bin = join(root, "sandbox-bin");
  mkdirSync(bin, { recursive: true });
  const shim = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  shim("cat", 'printf "%s\\n" "$FAKE_APPARMOR"');
  shim("grep", '[ "$FAKE_SECCOMP" = 2 ]');
  if (host.sandboxMissingSocat) rmSync(join(bin, "socat"), { force: true });
  else shim("socat", '[ "$1" = "-V" ]');
  if (host.sandboxMissing) rmSync(join(bin, "bwrap"), { force: true });
  else shim("bwrap", [
    'printf "%s\\n" "$*" >> "$FAKE_BWRAP_ATTEMPTS"',
    'case " $* " in',
    '  *" --unshare-ipc "*)',
    '    proc_denial=$FAKE_BWRAP_PROC_DENIAL',
    '    case " $* " in',
    '      *" --unshare-net "*) ;;',
    '      *)',
    '        [ -z "$FAKE_SHARED_DENIAL" ] || { printf "%s\\n" "$FAKE_SHARED_DENIAL" >&2; exit 1; }',
    '        proc_denial=${FAKE_SHARED_PROC_DENIAL:-$proc_denial} ;;',
    '    esac ;;',
    '  *" --unshare-pid "*)',
    '    [ -z "$FAKE_CLAUDE_BASH_DENIAL" ] || { printf "%s\\n" "$FAKE_CLAUDE_BASH_DENIAL" >&2; exit 1; }',
    '    proc_denial=$FAKE_CLAUDE_PROC_DENIAL ;;',
    '  *" --dev-bind "*)',
    '    [ -z "$FAKE_CLAUDE_DENIAL" ] || { printf "%s\\n" "$FAKE_CLAUDE_DENIAL" >&2; exit 1; }',
    '    exec socat -V ;;',
    'esac',
    'case " $* " in',
    '  *" --proc "*) [ -z "$proc_denial" ] || { printf "%s\\n" "$proc_denial" >&2; exit 1; } ;;',
    'esac',
    '[ -z "$FAKE_BWRAP_DENIAL" ] || { printf "%s\\n" "$FAKE_BWRAP_DENIAL" >&2; exit 1; }',
  ].join("\n"));
  const result = spawnSync("/bin/sh", ["-c", script, marker, profile, mode], {
    env: {
      PATH: bin,
      FAKE_APPARMOR: host.apparmor && options.includes(`apparmor=${profile}`) ? `${profile} (enforce)` : "unconfined",
      FAKE_SECCOMP: options.some((arg) => arg.startsWith("seccomp={")) && !host.sandboxNoSeccomp ? "2" : "0",
      FAKE_BWRAP_ATTEMPTS: join(root, "bwrap-attempts"),
      FAKE_BWRAP_PROC_DENIAL: host.sandboxProcError ?? "",
      FAKE_BWRAP_DENIAL: host.sandboxError ?? "",
      FAKE_SHARED_DENIAL: host.sandboxSharedError ?? "",
      FAKE_SHARED_PROC_DENIAL: host.sandboxSharedProcError ?? "",
      FAKE_CLAUDE_DENIAL: host.sandboxClaudeError ?? "",
      FAKE_CLAUDE_BASH_DENIAL: host.sandboxClaudeBashError ?? "",
      FAKE_CLAUDE_PROC_DENIAL: host.sandboxClaudeProcError ?? "",
    },
    encoding: "utf8",
  });
  if (probeName && runMeta?.autoRemove) rmSync(dir(probeName), { recursive: true, force: true });
  if (!host.sandboxDropsOutput) process.stdout.write(result.stdout);
  if (result.status !== 0) fail(result.stderr.trim(), result.status ?? 1);
}

function run(rest) {
  if (rest.at(-1).includes("tar --quoting-style=literal -df -")) {
    const volume = rest[rest.indexOf("--volume") + 1].split(":")[0];
    const home = join(root, "volume-homes", volume);
    mkdirSync(home, { recursive: true });
    process.exit(spawnSync("sh", ["-c", rest.at(-1).replace("cd /to ", `cd '${home}' `)], { stdio: "inherit" }).status ?? 1);
  }
  if (rest.at(-1)?.includes("stat -c %u /from")) {
    const mountSpec = rest.find((arg, i) => rest[i - 1] === "--mount");
    const volume = mountSpec ? mountOf(mountSpec).Name : rest.find((arg, i) => rest[i - 1] === "--volume")?.split(":")[0];
    let at = 0;
    while (at < rest.length && rest[at].startsWith("--")) at += ["--rm", "--privileged", "--init", "--interactive"].includes(rest[at]) ? 1 : 2;
    const image = rest[at];
    const expected = host.imageBoxUid && image in host.imageBoxUid ? host.imageBoxUid[image] : (host.boxUid ?? 1000);
    if (expected === null) return console.log("NO_BOX_USER");
    const owner = host.homeVolumeUid && volume in host.homeVolumeUid ? host.homeVolumeUid[volume] : 1000;
    const kept = join(root, "volume-homes", volume);
    const hasFiles = existsSync(kept) && readdirSync(kept).length > 0;
    return console.log(`${hasFiles ? "OK" : "EMPTY"} ${owner} ${expected}`);
  }
  if (rest.at(-1) === "du -sk /from") return console.log(`${host.snapshotVolumeKiB ?? 1024} /from`);
  if (rest.at(-1) === "df -Pk /space") return console.log(`Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/fake 1000000 ${host.snapshotUsedKiB ?? 100000} 900000 10% /space`);
  if (rest.at(-1) === "df -Pk /") {
    if (host.failDiskFree) fail(typeof host.failDiskFree === "string" ? host.failDiskFree : "disk probe failed", 1);
    const avail = host.freeDiskKb ?? 104_857_600;
    const total = Math.max(avail + 20_000_000, 209_715_200);
    return console.log(`Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay ${total} ${total - avail} ${avail} 10% /`);
  }
  if (rest.includes("/from/.")) {
    if (host.failSnapshotCopy) fail("Snapshot copy failed");
    const { source, target } = copyVolumes(rest);
    const volumes = read("volumes.json", {});
    const copier = copyContainer(rest, "running").Name.slice(1);
    if (host.holdRestoreCopy && source.startsWith("bbbox-snapshot-")) waitFor(host.holdRestoreCopy);
    if (host.holdTakeCopy && !source.startsWith("bbbox-snapshot-")) waitFor(host.holdTakeCopy);
    if (!existsSync(join(dir(copier), "config.json"))) fail("The copy's container was removed while it ran", 137);
    rmSync(dir(copier), { recursive: true, force: true });
    if (host.failRestoreCopy && source.startsWith("bbbox-snapshot-")) fail("Restore copy failed");
    if (!volumes[source] || !read("volumes.json", {})[target]) fail("Snapshot copy has a missing volume");
    const now = read("volumes.json", {});
    now[target].Files = structuredClone(volumes[source].Files ?? {});
    write("volumes.json", now);
    return;
  }
  appendFileSync(join(root, "probes"), `${JSON.stringify(rest)}\n`);
  const runDevices = rest.flatMap((arg, i) => (rest[i - 1] === "--device" ? [arg] : []));
  if (rest.at(-1)?.includes("--query-gpu=index,uuid,name,memory.total,memory.free")) {
    for (const device of runDevices) {
      if (!(host.gpus ?? []).includes(device) && !(device === "nvidia.com/gpu=all" && (host.gpus?.length || host.allGpus))) fail(`docker: Error response from daemon: could not select device driver "cdi" with capabilities: []: unresolvable CDI devices ${device}`, 125);
    }
    return probeCards(runDevices);
  }
  const mounts = rest.flatMap((arg, i) => (rest[i - 1] === "--mount" ? [mountOf(arg)] : []));
  if (mounts.some((mount) => mount.Source === "/var/lib/lxcfs")) {
    checkMounts(mounts);
    console.log("MemTotal:        4194304 kB");
    if (host.lxcfsCpuOnline ?? true) console.log("cpu-online");
    return;
  }
  let at = 0;
  while (at < rest.length && rest[at].startsWith("--")) at += ["--rm", "--privileged", "--init"].includes(rest[at]) ? 1 : 2;
  const [image, ...command] = rest.slice(at);
  if (command.join(" ") === "cat /proc/self/mountinfo") {
    for (const [i, mount] of mounts.entries()) {
      const lxcfs = host.containerLxcfs && mount.Source.startsWith("/proc/") ? "fuse.lxcfs lxcfs" : host.containerLxcfs && mount.Source === "/sys/devices/system/cpu/online" ? "fuse.lxcfs lxcfs" : mount.Source.startsWith("/proc/") ? "proc proc" : "sysfs sysfs";
      console.log(`${200 + i} 190 0:${60 + i} ${mount.Source} ${mount.Target} ro,relatime - ${lxcfs} rw`);
    }
    return;
  }
  if (!(image in read("images.json", {}))) fail(`Unable to find image '${image}' locally\ndocker: Error response from daemon: No such image: ${image}`, 125);
  if (command.at(-3) === "bbbox-codex-sandbox") {
    const flags = rest.slice(0, at);
    const nameAt = flags.indexOf("--name");
    const labels = Object.fromEntries(flags.flatMap((arg, i) => (flags[i - 1] === "--label" ? [arg.split(/=(.*)/s).slice(0, 2)] : [])));
    return sandboxProbe(command.slice(-5), securityOptions(flags, "run"), {
      name: nameAt >= 0 ? flags[nameAt + 1] : null,
      image,
      labels,
      autoRemove: flags.includes("--rm"),
    });
  }
  if (command.includes("/usr/sbin/unix_chkpwd")) {
    if (host.apparmorRefusesSetgid) fail("/usr/sbin/unix_chkpwd: error while loading shared libraries: /usr/lib/x86_64-linux-gnu/libc.so.6: cannot apply additional memory protection after relocation: Permission denied", 127);
    return console.log("-1");
  }
  if (command.join(" ") === "cat /sys/fs/cgroup/cpuset.cpus.effective") {
    if (host.cgroupV1) fail("cat: /sys/fs/cgroup/cpuset.cpus.effective: No such file or directory", 1);
    return console.log(host.cpuList ?? `0-${hostCpus().length - 1}`);
  }
  fail(`fake docker: no run for ${command.join(" ")}`, 2);
}

function nextVolumeCreatedAt() {
  const seq = read("volume-seq.json", 0) + 1;
  write("volume-seq.json", seq);
  const base = host.systemTime ? Date.parse(host.systemTime) : Date.now();
  return new Date(base + seq * 1000).toISOString();
}

function volumeMount(spec) {
  const colon = spec.indexOf(":");
  if (colon === -1) {
    const id = randomBytes(32).toString("hex");
    const volumes = read("volumes.json", {});
    volumes[id] = { Name: id, Labels: null, Anonymous: true, CreatedAt: nextVolumeCreatedAt() };
    write("volumes.json", volumes);
    return { Type: "volume", Name: id, Source: id, Target: spec, ReadOnly: false, Anonymous: true };
  }
  const name = spec.slice(0, colon);
  const [target, mode] = spec.slice(colon + 1).split(":");
  if (name.startsWith("/")) return { Type: "bind", Name: "", Source: name, Target: target, ReadOnly: mode === "ro", Anonymous: false };
  const volumes = read("volumes.json", {});
  if (!(name in volumes)) {
    volumes[name] = { Name: name, Labels: null, Anonymous: false, CreatedAt: nextVolumeCreatedAt() };
    write("volumes.json", volumes);
  }
  return { Type: "volume", Name: name, Source: name, Target: target, ReadOnly: mode === "ro", Anonymous: false };
}

function create(rest) {
  if (rest.includes("/from/.")) return createCopy(rest);
  const labels = {};
  const env = [];
  const devices = [];
  const mounts = [];
  const volumeSpecs = [];
  const options = {};
  let i = 0;
  const value = () => rest[++i];
  for (; i < rest.length && rest[i].startsWith("--"); i++) {
    const flag = rest[i];
    if (flag === "--label") {
      const [key, ...parts] = value().split("=");
      labels[key] = parts.join("=");
    } else if (flag === "--env") env.push(value());
    else if (flag === "--device") devices.push(value());
    else if (flag === "--mount") mounts.push(mountOf(value()));
    else if (flag === "--volume" || flag === "-v") volumeSpecs.push(value());
    else if (["--init", "--privileged"].includes(flag)) options[flag] = true;
    else options[flag] = value();
  }
  const [asked, ...command] = rest.slice(i);
  const image = imageNamedBy(asked);
  const security = securityOptions(rest.slice(0, i), "create");
  const name = options["--name"];
  if (host.failCreateMatching && new RegExp(host.failCreateMatching).test(asked)) fail("Error response from daemon: the container could not be created");
  if (host.failCreateOnce) {
    const marker = join(root, "create-failed-once");
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      fail(typeof host.failCreateOnce === "string" ? host.failCreateOnce : "Error response from daemon: the container could not be created");
    }
  }
  checkCpus(options["--cpuset-cpus"]);
  checkMounts(mounts);
  const images = read("images.json", {});
  if (!(image in images)) fail(`Error response from daemon: No such image: ${image}`);
  const network = options["--network"];
  if (!(network in read("networks.json", {}))) fail(`Error response from daemon: network ${network} not found`);
  for (const device of devices) {
    if (!(host.gpus ?? []).includes(device) && !(device === "nvidia.com/gpu=all" && host.allGpus)) fail(`Error response from daemon: could not select device driver "cdi" with capabilities: []: unresolvable CDI devices ${device}`);
  }
  const id = typeof host.containerId === "string" ? host.containerId : randomBytes(32).toString("hex");
  try {
    mkdirSync(dir(name));
  } catch {
    fail(`Error response from daemon: Conflict. The container name "/${name}" is already in use by container "${find(name)?.Id ?? "?"}". You have to remove (or rename) that container to be able to reuse that name.`);
  }
  mounts.push(...volumeSpecs.map(volumeMount));
  if (host.deleteVolumeBeforeCreate) {
    const marker = join(root, "deleted-before-create");
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      const known = read("volumes.json", {});
      if (host.deleteVolumeBeforeCreate in known) {
        delete known[host.deleteVolumeBeforeCreate];
        write("volumes.json", known);
      }
      rmSync(join(root, "volume-homes", host.deleteVolumeBeforeCreate), { recursive: true, force: true });
    }
  }
  if (host.replaceVolumeBeforeCreate) {
    const marker = join(root, "replaced-before-create");
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      const vol = host.replaceVolumeBeforeCreate;
      const known = read("volumes.json", {});
      known[vol] = { Name: vol, Labels: null, Anonymous: false, CreatedAt: nextVolumeCreatedAt() };
      write("volumes.json", known);
      const dirPath = join(root, "volume-homes", vol);
      mkdirSync(dirPath, { recursive: true });
      writeFileSync(join(dirPath, "restored.txt"), "user-restored\n");
    }
  }
  {
    const known = read("volumes.json", {});
    let changed = false;
    for (const mount of mounts) {
      if (mount.Type === "volume" && mount.Name && !(mount.Name in known)) {
        known[mount.Name] = { Name: mount.Name, Labels: null, Anonymous: false, CreatedAt: nextVolumeCreatedAt() };
        changed = true;
      }
    }
    if (changed) write("volumes.json", known);
  }
  for (const target of read("image-volumes.json", {})[image] ?? []) {
    if (!mounts.some((mount) => mount.Target === target)) mounts.push(volumeMount(target));
  }
  mkdirSync(join(dir(name), "etc"));
  const homeVolume = mounts.find((mount) => mount.Type === "volume" && mount.Target === "/home/box");
  if (homeVolume) {
    const kept = join(root, "volume-homes", homeVolume.Name);
    const first = !existsSync(kept);
    mkdirSync(kept, { recursive: true });
    if (first && !homeVolume.NoCopy && existsSync(imageHome(image))) cpSync(imageHome(image), kept, { recursive: true });
    symlinkSync(kept, join(dir(name), "home"));
  } else {
    mkdirSync(join(dir(name), "home"));
    if (existsSync(imageHome(image))) cpSync(imageHome(image), join(dir(name), "home"), { recursive: true });
  }
  if (existsSync(imageIdentityRoot(image))) cpSync(imageIdentityRoot(image), identityRoot(name), { recursive: true });
  if (existsSync(imageVarLib(image))) cpSync(imageVarLib(image), join(dir(name), "var-lib"), { recursive: true });
  if (existsSync(imageUsrShare(image))) cpSync(imageUsrShare(image), join(dir(name), "usr-share"), { recursive: true });
  save({
    Id: id,
    Created: host.systemTime ?? new Date().toISOString(),
    Name: `/${name}`,
    // The ID of the image it was made from, as docker gives it: a tag moved later names another.
    Image: asked.startsWith("sha256:") ? asked : read("image-ids.json", {})[image] ?? `sha256:${createHash("sha256").update(image).digest("hex")}`,
    State: { Status: "created", ExitCode: 0 },
    Config: { Hostname: options["--hostname"], Image: image, Labels: { ...(images[image] ?? {}), ...labels }, Env: inheritedEnv(read("image-env.json", {})[image] ?? [], env), Cmd: command },
    HostConfig: {
      NanoCpus: Math.round(Number(options["--cpus"]) * 1e9),
      CpusetCpus: options["--cpuset-cpus"] ?? "",
      Memory: Number.parseInt(options["--memory"], 10) * MiB,
      MemorySwap: Number.parseInt(options["--memory-swap"], 10) * MiB,
      ShmSize: Number.parseInt(options["--shm-size"], 10) * MiB,
      Privileged: options["--privileged"] === true,
      SecurityOpt: security,
      Init: options["--init"] === true,
      RestartPolicy: { Name: options["--restart"] },
      Devices: devices,
      ...(mounts.length ? { Mounts: mounts } : {}),
    },
    NetworkSettings: { Networks: { [network]: { IPAddress: "" } } },
  });
  if (host.holdAfterCreate && labels["bbbox.box"] === host.holdAfterCreate.boxId) {
    if (host.holdAfterCreate.createdFile) writeFileSync(host.holdAfterCreate.createdFile, id);
    waitFor(host.holdAfterCreate.releaseFile);
  }
  console.log(id);
}

function bootIdentity(name, found) {
  const identity = identityRoot(name);
  if (!existsSync(identity)) return { ok: true };
  rmSync(join(identity, "run"), { recursive: true, force: true });
  if (host.skipIdentityBootMatching && new RegExp(host.skipIdentityBootMatching).test(name)) return { ok: true };
  const boot = spawnSync("bash", [identityToolIn(identity), "boot", "--value", envValue(found, "BBBOX_IDENTITY")], { env: identityEnv(name, found), encoding: "utf8" });
  return { ok: boot.status === 0, said: `${boot.stdout ?? ""}${boot.stderr ?? ""}` };
}

function inContainer(name, text) {
  return text
    .replaceAll("/etc/environment", join(dir(name), "etc", "environment"))
    .replaceAll("/run/bb-box/", `${join(dir(name), "run", "bb-box")}/`)
    .replaceAll("/var/lib/bb-box/", `${join(dir(name), "var-lib", "bb-box")}/`)
    .replace(/\/usr\/share\/bb-box(?=\/|$|[\s'"])/g, join(dir(name), "usr-share", "bb-box"))
    .replaceAll("/usr/local/libexec/bb-box/", `${join(dir(name), "libexec", "bb-box")}/`)
    .replaceAll("/home/box", join(dir(name), "home"))
    .replaceAll(IDENTITY_TOOL, identityToolIn(identityRoot(name)))
    .replaceAll("sudo -n ", "");
}

const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;

function lowestFreeAddress(starting) {
  const taken = new Set(names().map(load).filter((other) => other.Id !== starting.Id).flatMap((other) => Object.values(other.NetworkSettings.Networks).map((network) => network.IPAddress)).filter(Boolean));
  for (let host = 2; host < 255; host++) if (!taken.has(`172.30.0.${host}`)) return `172.30.0.${host}`;
  fail("Error response from daemon: no available IPv4 addresses on this network's address pools");
}

function connect(found) {
  const address = lowestFreeAddress(found);
  for (const network of Object.values(found.NetworkSettings.Networks)) network.IPAddress = address;
}

function disconnect(found) {
  for (const network of Object.values(found.NetworkSettings.Networks)) network.IPAddress = "";
}

function servicesStarted(name) {
  const calls = existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8").split("\n").filter(Boolean).length : 0;
  appendFileSync(SERVICES_LOG, `${JSON.stringify([name, calls])}\n`);
}

function startServicesAfterTheHold(name, found) {
  const hold = join(dir(name), "fork-hold");
  writeFileSync(hold, inContainer(name, readFileSync(FORK_HOLD_SCRIPT, "utf8")), { mode: 0o755 });
  const ready = join(dir(name), "run", "bb-box", "ready");
  const afterTheHold = [
    `bash ${quoted(hold)} || exit 1`,
    host.neverReady ? "" : `touch ${quoted(ready)} || exit 1`,
    `printf '%s\\n' "[\\"${name}\\",$(grep -c '' ${quoted(join(root, "log"))})]" >>${quoted(SERVICES_LOG)}`,
  ].join("\n");
  const [command, ...commandArgs] = [...JSON.parse(process.env.FAKE_GROUP ?? "[]"), "bash", "-c", afterTheHold];
  const child = spawn(command, commandArgs, {
    env: { PATH: pathWithHostStubs(root, [], process.env.PATH), ...ownedFoldersEnv([root], join(root, "tmp")), BBBOX_FORK_HOLD: envValue(found, "BBBOX_FORK_HOLD"), BBBOX_IDENTITY: envValue(found, "BBBOX_IDENTITY") },
    stdio: "ignore",
  });
  child.unref();
  writeFileSync(join(dir(name), HOLD_PID), String(child.pid ?? ""));
}

function stopTheHold(name) {
  const file = join(dir(name), HOLD_PID);
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8"));
  rmSync(file, { force: true });
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function waitFor(file) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(file)) Atomics.wait(pause, 0, 0, 20);
}

function imageHome(image) {
  return join(root, "image-homes", createHash("sha256").update(image).digest("hex"));
}

function imageVarLib(image) {
  return join(root, "image-var-libs", createHash("sha256").update(image).digest("hex"));
}

function imageUsrShare(image) {
  return join(root, "image-usr-shares", createHash("sha256").update(image).digest("hex"));
}

function inheritedEnv(fromImage, given) {
  const keyOf = (entry) => entry.slice(0, entry.indexOf("="));
  const givenKeys = new Set(given.map(keyOf));
  return [...fromImage.filter((entry) => !givenKeys.has(keyOf(entry))), ...given];
}

function container(command, rest) {
  switch (command) {
    case "create":
      return create(rest);
    case "run":
      return run(rest);
    case "cp": {
      const [ref, path] = rest[0].split(":");
      const found = find(ref) ?? fail(`Error response from daemon: No such container: ${ref}`);
      if (path !== "/home/box/." || rest[1] !== "-") fail(`fake docker: no cp for ${rest.join(" ")}`, 2);
      process.exit(spawnSync("tar", ["-C", join(dir(found.Name.slice(1)), "home"), "-cf", "-", "."], { stdio: ["ignore", "inherit", "inherit"] }).status ?? 1);
    }
    case "ls": {
      const filters = [];
      let format = null;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--filter") filters.push(rest[++i].replace(/^label=/, ""));
        else if (rest[i] === "--format") format = rest[++i];
      }
      for (const found of names().map(load)) {
        const labels = found.Config.Labels;
        if (filters.every((filter) => {
          const [key, ...parts] = filter.split("=");
          if (key === "ancestor") return found.Image === parts.join("=");
          if (key === "volume") return (found.HostConfig.Mounts ?? []).some((mount) => mount.Name === parts.join("="));
          return labels[key] === parts.join("=");
        })) {
          if (format) {
            console.log(format.replaceAll("{{.Names}}", found.Name.slice(1)).replaceAll("{{.ID}}", found.Id));
          } else {
            console.log(found.Id);
          }
        }
      }
      return;
    }
    case "inspect": {
      const at = rest.indexOf("--format");
      const format = at === -1 ? null : rest[at + 1];
      const refs = rest.filter((ref, index) => !ref.startsWith("-") && (at === -1 || index !== at + 1));
      const found = refs.map((ref) => [ref, find(ref)]);
      const entries = found.filter(([, entry]) => entry).map(([, entry]) => ({ RestartCount: 0, ...entry, SizeRw: host.snapshotLayerBytes ?? 4096, Mounts: host.snapshotMounts ?? (entry.HostConfig.Mounts ?? []).map((mount) => ({ Type: mount.Type, Name: mount.Name, Destination: mount.Target, RW: !mount.ReadOnly })) }));
      const failedInspect = join(root, "image-inspect-failed");
      if (host.failContainerInspectOnceOnImage && entries.some((entry) => entry.Image === host.failContainerInspectOnceOnImage) && !existsSync(failedInspect)) {
        writeFileSync(failedInspect, "");
        fail("Error response from daemon: could not inspect the new container");
      }
      if (format) {
        const lookup = (rootValue, path, optional) => {
          let current = rootValue;
          for (let index = 0; index < path.length; index++) {
            const key = path[index];
            if (current === null || current === undefined || typeof current !== "object" || !(key in current)) {
              if (optional && index === path.length - 1) return null;
              fail(`template parsing error: template: :1: executing "" at <.${path.slice(0, index + 1).join(".")}>: map has no entry for key "${key}"`);
            }
            current = current[key];
          }
          return current;
        };
        for (const entry of entries) {
          console.log(format.replace(/{{json (?:\(index (\.[\w.]+) "([^"]+)"\)|(\.[\w.]+))}}/g, (_, indexed, key, field) => {
            if (indexed) return JSON.stringify(lookup(entry, [...indexed.slice(1).split("."), key], true));
            return JSON.stringify(lookup(entry, field.slice(1).split("."), false));
          }));
        }
      } else {
        console.log(JSON.stringify(entries, null, 2));
      }
      const missing = found.find(([, entry]) => !entry);
      if (missing) fail(`Error response from daemon: No such container: ${missing[0]}`);
      return;
    }
    case "start": {
      const found = find(rest.at(-1)) ?? fail(`Error response from daemon: No such container: ${rest.at(-1)}`);
      if (found.Config.Labels[COPY_INTO]) return runCopy(found);
      const name = found.Name.slice(1);
      mkdirSync(join(dir(name), "run", "bb-box"), { recursive: true });
      if (host.holdStartUntil && new RegExp(host.holdStartMatching ?? "").test(name)) waitFor(host.holdStartUntil);
      connect(found);
      const identity = bootIdentity(name, found);
      if (host.failStart || (host.failStartMatching && new RegExp(host.failStartMatching).test(name)) || (host.failStartImage && new RegExp(host.failStartImage).test(found.Image))) {
        writeFileSync(join(dir(name), "logs"), "bb-box-start: something went wrong\n");
        found.State = { Status: "exited", ExitCode: 1 };
      } else if (!identity.ok) {
        writeFileSync(join(dir(name), "logs"), `${identity.said}bb-box-start: the identity reset failed, so the box starts nothing and never says it is ready\n`);
        found.State = { Status: "exited", ExitCode: 1 };
      } else if (found.Config.Labels[IMAGE_HOLDS_FORKS] === "1" && envValue(found, "BBBOX_FORK_HOLD") === "1") {
        found.State = { Status: "running", ExitCode: 0 };
        startServicesAfterTheHold(name, found);
      } else {
        if (!host.neverReady) writeFileSync(join(dir(name), "run", "bb-box", "ready"), "");
        found.State = { Status: "running", ExitCode: 0 };
        servicesStarted(name);
      }
      if (found.State.Status !== "running") disconnect(found);
      save(found);
      return console.log(name);
    }
    case "update": {
      // As Docker's: --cpus, --memory and --memory-swap, and memory never above memory-swap.
      const options = {};
      let i = 0;
      for (; i < rest.length - 1 && rest[i].startsWith("--"); i += 2) options[rest[i]] = rest[i + 1];
      const ref = rest.at(-1);
      const found = find(ref) ?? fail(`Error response from daemon: No such container: ${ref}`);
      if (host.failUpdate) fail(`Error response from daemon: Cannot update container ${found.Id}: ${host.failUpdate}`);
      const config = { ...found.HostConfig };
      if (options["--cpus"] !== undefined) config.NanoCpus = Math.round(Number(options["--cpus"]) * 1e9);
      if (options["--cpuset-cpus"] !== undefined) {
        checkCpus(options["--cpuset-cpus"]);
        config.CpusetCpus = options["--cpuset-cpus"];
      }
      if (options["--restart"] !== undefined) config.RestartPolicy = { Name: options["--restart"] };
      if (options["--memory"] !== undefined) config.Memory = Number.parseInt(options["--memory"], 10) * MiB;
      if (options["--memory-swap"] !== undefined) config.MemorySwap = Number.parseInt(options["--memory-swap"], 10) * MiB;
      if (config.MemorySwap > 0 && config.Memory > config.MemorySwap) {
        fail(`Error response from daemon: Cannot update container ${found.Id}: Memory limit should be smaller than already set memoryswap limit, update the memoryswap at the same time`);
      }
      found.HostConfig = config;
      save(found);
      return console.log(ref);
    }
    case "kill":
    case "stop": {
      const found = find(rest.at(-1)) ?? fail(`Error response from daemon: No such container: ${rest.at(-1)}`);
      if (command === "kill" && found.State.Status !== "running") fail(`Error response from daemon: cannot kill container: ${rest.at(-1)}: container ${found.Id} is not running`);
      stopTheHold(found.Name.slice(1));
      rmSync(join(dir(found.Name.slice(1)), "run"), { recursive: true, force: true });
      rmSync(join(identityRoot(found.Name.slice(1)), "run"), { recursive: true, force: true });
      found.State = { Status: "exited", ExitCode: 0 };
      disconnect(found);
      save(found);
      return console.log(rest.at(-1));
    }
    case "rename": {
      const [from, to] = rest;
      const found = find(from) ?? fail(`Error response from daemon: No such container: ${from}`);
      renameSync(dir(found.Name.slice(1)), dir(to));
      found.Name = `/${to}`;
      save(found);
      if (host.failAfterRename) {
        const marker = join(root, "failed-after-rename");
        if (!existsSync(marker)) {
          writeFileSync(marker, "");
          if (host.downAfterRename) {
            const nextHost = { ...host, down: true };
            writeFileSync(join(root, "host.json"), JSON.stringify(nextHost));
          }
          fail("Cannot connect to the Docker daemon: connection lost after rename");
        }
      }
      return;
    }
    case "rm": {
      const refs = rest.filter((arg) => !arg.startsWith("-"));
      const force = rest.includes("--force") || rest.includes("-f");
      const errors = [];
      for (const ref of refs) {
        const found = find(ref);
        if (!found) {
          errors.push(`Error response from daemon: No such container: ${ref}`);
          continue;
        }
        if (!force && found.State.Status === "running") {
          errors.push(`Error response from daemon: cannot remove container "${ref}": container is running: stop the container before removing or force remove`);
          continue;
        }
        if (host.failRemoveMatching && new RegExp(host.failRemoveMatching).test(found.Name.slice(1))) {
          errors.push(`Error response from daemon: could not remove container ${ref}: device or resource busy`);
          continue;
        }
        if (rest.includes("--volumes")) {
          const volumes = read("volumes.json", {});
          let changed = false;
          for (const mount of found.HostConfig.Mounts ?? []) {
            if (mount.Anonymous && volumes[mount.Name]) {
              delete volumes[mount.Name];
              changed = true;
            }
          }
          if (changed) write("volumes.json", volumes);
        }
        stopTheHold(found.Name.slice(1));
        rmSync(dir(found.Name.slice(1)), { recursive: true, force: true });
        console.log(ref);
      }
      if (errors.length) fail(errors.join("\n"));
      return;
    }
    case "commit": {
      if (host.failSnapshotCommit) fail("Snapshot commit failed");
      if (host.prunesDuringCommits) {
        write("host.json", { ...host, prunesDuringCommits: host.prunesDuringCommits - 1 });
        fail("Error response from daemon: failed to export layer: CreateDiff: failed to commit: rename /var/lib/containerd/io.containerd.content.v1.content/ingest/0a1b/data /var/lib/containerd/io.containerd.content.v1.content/blobs/sha256/2c3d: no such file or directory");
      }
      // The image of a container: its image's labels, the container's, then each --change LABEL.
      const [ref, tag] = rest.filter((arg, i) => !arg.startsWith("--") && rest[i - 1] !== "--change");
      const found = find(ref) ?? fail(`Error response from daemon: No such container: ${ref}`);
      const images = read("images.json", {});
      const labels = { ...(images[found.Config.Image] ?? {}), ...found.Config.Labels };
      for (let i = 0; i < rest.length; i++) {
        const change = rest[i] === "--change" ? rest[++i] : null;
        const label = change && /^LABEL ([^=]+)=(.*)$/s.exec(change);
        if (label) labels[label[1]] = JSON.parse(label[2]);
      }
      const env = new Map((found.Config.Env ?? []).map((entry) => { const at = entry.indexOf("="); return [entry.slice(0, at), entry.slice(at + 1)]; }));
      for (let i = 0; i < rest.length; i++) {
        const match = rest[i] === "--change" && /^ENV ([^=]+)=(.*)$/s.exec(rest[++i]);
        if (match) env.set(match[1], match[2]);
      }
      if (lstatSync(join(dir(found.Name.slice(1)), "home")).isSymbolicLink()) mkdirSync(imageHome(tag), { recursive: true });
      else cpSync(join(dir(found.Name.slice(1)), "home"), imageHome(tag), { recursive: true });
      if (existsSync(join(dir(found.Name.slice(1)), "var-lib"))) cpSync(join(dir(found.Name.slice(1)), "var-lib"), imageVarLib(tag), { recursive: true });
      if (existsSync(join(dir(found.Name.slice(1)), "usr-share"))) cpSync(join(dir(found.Name.slice(1)), "usr-share"), imageUsrShare(tag), { recursive: true });
      const identity = identityRoot(found.Name.slice(1));
      if (existsSync(identity)) cpSync(identity, imageIdentityRoot(tag), { recursive: true, filter: (path) => path !== join(identity, "run") });
      write("image-env.json", { ...read("image-env.json", {}), [tag]: [...env].map(([key, value]) => `${key}=${value}`) });
      const committed = `sha256:${randomBytes(32).toString("hex")}`;
      const parent = imageIdOf(found.Config.Image);
      write("images.json", { ...images, [tag]: labels });
      write("image-ids.json", { ...read("image-ids.json", {}), [tag]: committed });
      const chain = read("image-chain.json", {});
      write("image-chain.json", { [parent]: { parent: null, bytes: imageBytes(parent) }, ...chain, [committed]: { parent, bytes: imageBytes(parent) + (host.snapshotLayerBytes ?? 4096) } });
      return console.log(`sha256:${randomBytes(32).toString("hex")}`);
    }
    case "logs": {
      const found = find(rest.at(-1)) ?? fail(`Error response from daemon: No such container: ${rest.at(-1)}`);
      const logs = join(dir(found.Name.slice(1)), "logs");
      if (existsSync(logs)) process.stdout.write(readFileSync(logs));
      return;
    }
    default:
      fail(`fake docker: unknown command container ${command}`, 2);
  }
}

function exec(rest) {
  if (host.dropAttach) process.exit(0);
  const env = {};
  let workdir = null;
  let i = 0;
  for (; i < rest.length && rest[i].startsWith("-"); i++) {
    const flag = rest[i];
    if (flag === "-i") continue;
    if (flag === "-e" || flag === "--env") {
      const [key, ...parts] = rest[++i].split("=");
      env[key] = parts.join("=");
    } else if (flag === "-w" || flag === "--workdir") workdir = rest[++i];
    else if (flag === "-u" || flag === "--user") i++;
    else fail(`fake docker: unknown exec flag ${flag}`, 2);
  }
  const ref = rest[i];
  const found = find(ref) ?? fail(`Error response from daemon: No such container: ${ref}`);
  if (found.State.Status !== "running") fail(`Error response from daemon: container ${found.Id} is not running`);
  const lxcfsBroken = host.lxcfsBroken === true || (Array.isArray(host.lxcfsBroken) && host.lxcfsBroken.includes(found.Name.slice(1)));
  if (lxcfsBroken && (found.HostConfig.Mounts ?? []).some((mount) => mount.Target === "/proc/meminfo") && rest.slice(i + 1).includes("/proc/meminfo")) {
    fail("head: cannot open '/proc/meminfo' for reading: Transport endpoint is not connected", 1);
  }
  if (rest.at(-3) === "bbbox-codex-sandbox") return sandboxProbe(rest.slice(-5), found.HostConfig.SecurityOpt ?? []);
  const name = found.Name.slice(1);
  if (host.holdExecUntil && new RegExp(host.holdExecMatching ?? "").test([name, ...rest.slice(i + 1)].join(" "))) waitFor(host.holdExecUntil);
  const home = join(dir(name), "home");
  const own = (text) => inContainer(name, text);
  const [command, ...commandArgs] = [...JSON.parse(process.env.FAKE_GROUP ?? "[]"), ...rest.slice(i + 1).map(own)];
  const cards = cardsGiven(found.HostConfig.Devices ?? [], found.HostConfig.Privileged === true);
  const gpuEnv = Object.fromEntries((found.Config.Env ?? []).filter((pair) => /^(CUDA_VISIBLE_DEVICES|NVIDIA_VISIBLE_DEVICES)=/.test(pair)).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  const cardEnv = cards.length ? { PATH: pathWithHostStubs(root, [join(root, "gpu-bin")], process.env.PATH), FAKE_CARDS: JSON.stringify(host.smiListsNone ? [] : cards), FAKE_CUDA_IGNORES_VISIBLE: host.cudaIgnoresVisible ? "1" : "", FAKE_CUDA_NO_DEVICE: host.cudaNoDevice ? "1" : "", FAKE_CUDA_ERROR: host.cudaError ? String(host.cudaError) : "", FAKE_REAL_PYTHON: process.env.FAKE_REAL_PYTHON ?? "python3" } : {};
  const containerEnv = { ...identityEnv(name, found), HOME: home, ...gpuEnv, ...env, ...cardEnv };
  const refusal = refusalForRealHostTools("The fake docker", containerEnv.PATH);
  if (refusal) fail(refusal.trim(), 126);
  const child = spawn(command, commandArgs, {
    cwd: workdir ? own(workdir) : home,
    env: containerEnv,
    stdio: "inherit",
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => fail(`OCI runtime exec failed: ${error.message}`, 126));
  child.on("exit", (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));
}

function imageNamedBy(ref) {
  const images = read("images.json", {});
  if (ref in images) return ref;
  return Object.keys(images).find((tag) => imageIdOf(tag) === ref || `sha256:${createHash("sha256").update(tag).digest("hex")}` === ref) ?? ref;
}

function imageIdOf(name) {
  return read("image-ids.json", {})[name] ?? `sha256:${createHash("sha256").update(name).digest("hex")}`;
}

function imageBytes(id) {
  const chained = read("image-chain.json", {})[id];
  if (chained) return chained.bytes;
  const sizes = read("image-sizes.json", {});
  if (id in sizes) return sizes[id];
  const name = Object.keys(read("images.json", {})).find((each) => imageIdOf(each) === id);
  return sizes[name] ?? 6_500_000_000;
}

function layersOf(id) {
  const chained = read("image-chain.json", {})[id];
  if (chained?.parent) return [...layersOf(chained.parent), { id: `${id}:own`, bytes: chained.bytes - imageBytes(chained.parent) }];
  const count = host.snapshotLayers ?? 2;
  const whole = imageBytes(id);
  return Array.from({ length: count }, (_, i) => ({ id: `${id}:${i}`, bytes: Math.floor(whole / count) + (i === 0 ? whole % count : 0) }));
}

const [command, ...rest] = args;
switch (command) {
  case "--version":
    console.log("Docker version 29.0.0, build fake");
    break;
  case "info":
    info();
    break;
  case "system": {
    if (rest[0] === "df") {
      if (host.failSystemDf) fail(typeof host.failSystemDf === "string" ? host.failSystemDf : "system df failed", 1);
      const cacheSize = host.buildCacheSize ?? "0B";
      const cacheReclaimable = host.buildCacheReclaimable ?? "0B";
      const rows = [
        { Active: "0", Reclaimable: "0B", Size: "0B", TotalCount: String(Object.keys(read("images.json", {})).length), Type: "Images" },
        { Active: "0", Reclaimable: "0B", Size: "0B", TotalCount: String(names().length), Type: "Containers" },
        { Active: "0", Reclaimable: "0B", Size: "0B", TotalCount: String(Object.keys(read("volumes.json", {})).length), Type: "Local Volumes" },
        { Active: "0", Reclaimable: cacheReclaimable, Size: cacheSize, TotalCount: cacheSize === "0B" ? "0" : "1", Type: "Build Cache" },
      ];
      for (const row of rows) console.log(JSON.stringify(row));
      break;
    }
    fail(`fake docker: unknown command system ${rest[0]}`, 2);
  }
  case "container":
    container(rest[0], rest.slice(1));
    break;
  case "run":
    run(rest);
    break;
  case "pause":
  case "unpause": {
    if (command === "unpause" && host.failSnapshotUnpause) fail("Unpause failed");
    const found = find(rest[0]) ?? fail("No such container");
    found.State = { ...found.State, Status: command === "pause" ? "paused" : "running", Paused: command === "pause" };
    save(found);
    break;
  }
  case "exec":
    exec(rest);
    break;
  case "network": {
    const [sub, ...more] = rest;
    const networks = read("networks.json", {});
    const network = more.at(-1);
    if (sub === "inspect") {
      if (!(network in networks)) fail(`Error response from daemon: network ${network} not found`);
      const format = more[more.indexOf("--format") + 1];
      console.log(format === "{{json .Labels}}" ? JSON.stringify(networks[network]) : network);
    } else if (sub === "create") {
      if (network in networks) fail(`Error response from daemon: network with name ${network} already exists`);
      const labels = {};
      for (let i = 0; i < more.length; i++) {
        if (more[i] === "--label") {
          const [key, ...parts] = more[++i].split("=");
          labels[key] = parts.join("=");
        }
      }
      write("networks.json", { ...networks, [network]: labels });
      console.log(randomBytes(32).toString("hex"));
    } else fail(`fake docker: unknown command network ${sub}`, 2);
    break;
  }
  case "volume": {
    const volumes = () => read("volumes.json", {});
    const [sub, ...more] = rest;
    const inUse = (name) => names().map(load).some((container) => (container.HostConfig.Mounts ?? []).some((mount) => mount.Name === name));
    if (sub === "create") {
      const labels = {};
      let name = null;
      for (let i = 0; i < more.length; i++) {
        if (more[i] === "--label") {
          const [key, ...parts] = more[++i].split("=");
          labels[key] = parts.join("=");
        } else if (!more[i].startsWith("--")) name = more[i];
        else fail(`fake docker: unknown volume create flag ${more[i]}`, 2);
      }
      if (!name) fail("docker: 'docker volume create' requires 1 argument");
      const known = volumes();
      if (host.volumeCreateLabels && !(name in known)) known[name] = { Name: name, Labels: host.volumeCreateLabels, Anonymous: false, CreatedAt: nextVolumeCreatedAt() };
      if (!(name in known)) known[name] = { Name: name, Labels: labels, Anonymous: false, CreatedAt: nextVolumeCreatedAt() };
      write("volumes.json", known);
      console.log(name);
    } else if (sub === "inspect") {
      const formatAt = more.indexOf("--format");
      const format = formatAt >= 0 ? more[formatAt + 1] : null;
      const wanted = more.filter((arg, i) => !arg.startsWith("--") && more[i - 1] !== "--format");
      const known = volumes();
      for (const name of wanted) if (!(name in known)) fail(`Error response from daemon: get ${name}: no such volume`);
      if (format === "{{json .Labels}}") {
        for (const name of wanted) console.log(JSON.stringify(known[name].Labels));
      } else if (format === "{{json .}}") {
        for (const name of wanted) console.log(JSON.stringify({ Name: known[name].Name, Labels: known[name].Labels, CreatedAt: known[name].CreatedAt ?? null }));
      } else if (format === "{{.Name}}") {
        for (const name of wanted) console.log(known[name].Name);
      } else console.log(JSON.stringify(wanted.map((name) => ({ Name: known[name].Name, Labels: known[name].Labels, CreatedAt: known[name].CreatedAt ?? null })), null, 2));
    } else if (sub === "ls") {
      if (host.failVolumeList) fail("Volume list failed");
      if (host.failHomeVolumeList && more.includes("label=bbbox.home=true")) fail("Home volume list failed");
      const filters = [];
      let format = null;
      for (let i = 0; i < more.length; i++) {
        if (more[i] === "--filter") filters.push(more[++i]);
        else if (more[i] === "--format") format = more[++i];
      }
      const labelFormat = format ? /^\{\{\.Name\}\}\t\{\{\.Label "([^"]+)"\}\}$/.exec(format) : null;
      if (format && format !== "{{.Name}}" && !labelFormat) fail(`fake docker: volume ls format ${format} is not {{.Name}}`, 2);
      for (const [name, volume] of Object.entries(volumes())) {
        const labels = volume.Labels ?? {};
        const matches = filters.every((filter) => {
          if (filter === "dangling=true") return !inUse(name);
          if (!filter.startsWith("label=")) return true;
          const body = filter.slice("label=".length);
          const [key, ...parts] = body.split("=");
          return parts.length ? labels[key] === parts.join("=") : key in labels;
        });
        if (!matches) continue;
        console.log(labelFormat ? `${name}\t${labels[labelFormat[1]] ?? ""}` : name);
      }
    } else if (sub === "rm") {
      if (more.includes(host.failVolumeRemove)) fail("Volume removal failed");
      const wanted = more.filter((arg) => !arg.startsWith("-"));
      const known = volumes();
      const errors = [];
      for (const name of wanted) {
        if (host.volumeDisappearOnRemove === name) delete known[name];
        if (!(name in known)) errors.push(`Error response from daemon: get ${name}: no such volume`);
        else if (inUse(name)) errors.push(`Error response from daemon: remove ${name}: volume is in use`);
        else {
          delete known[name];
          rmSync(join(root, "volume-homes", name), { recursive: true, force: true });
          console.log(name);
        }
      }
      write("volumes.json", known);
      for (const name of wanted) if (!(name in known)) letALateCopyLandAfterRemoving(name);
      if (errors.length) fail(errors.join("\n"));
    } else fail(`fake docker: unknown command volume ${sub}`, 2);
    break;
  }
  case "image": {
    const images = read("images.json", {});
    const ids = read("image-ids.json", {});
    const dangling = read("dangling-images.json", {});
    const idOf = (name) => ids[name] ?? `sha256:${createHash("sha256").update(name).digest("hex")}`;
    const named = (ref) => (ref in images ? [ref] : Object.keys(images).filter((name) => idOf(name) === ref));
    const listContainers = () => readdirSync(join(root, "containers")).filter((n) => existsSync(join(root, "containers", n, "config.json"))).map((n) => JSON.parse(readFileSync(join(root, "containers", n, "config.json"), "utf8")));
    const containersOfId = (id) => listContainers().some((container) => container.Image === id);
    const containersOf = (name) => listContainers().some((container) => container.Config.Image === name || container.Image === idOf(name));
    const used = (names) => names.find((name) => (names.length === Object.keys(images).filter((other) => idOf(other) === idOf(name)).length) && containersOf(name));
    const matchesLabelFilters = (labels, filters) => filters.every((filter) => {
      if (filter.startsWith("label!=")) {
        const body = filter.slice("label!=".length);
        const [key, ...parts] = body.split("=");
        return parts.length ? labels[key] !== parts.join("=") : !(key in labels);
      }
      if (filter.startsWith("label=")) {
        const body = filter.slice("label=".length);
        const [key, ...parts] = body.split("=");
        return parts.length ? labels[key] === parts.join("=") : key in labels;
      }
      return true;
    });
    const [sub, ...more] = rest;
    if (sub === "inspect") {
      if (!more.includes("--format")) {
        console.log(JSON.stringify(more.map((ref) => {
          const [name] = named(ref);
          if (name) {
            return { Id: idOf(name), RepoTags: Object.keys(images).filter((tag) => idOf(tag) === idOf(name)), Config: { Labels: images[name], Env: read("image-env.json", {})[name] ?? [] }, RootFS: { Layers: layersOf(idOf(name)).map((layer) => layer.id) }, Size: imageBytes(idOf(name)) };
          }
          if (ref in dangling) {
            return { Id: ref, RepoTags: [], Config: { Labels: dangling[ref], Env: [] }, RootFS: { Layers: layersOf(ref).map((layer) => layer.id) }, Size: imageBytes(ref) };
          }
          fail(`No such image: ${ref}`);
        })));
        break;
      }
      const image = more.at(-1);
      if (host.failTagRead && more.includes("{{json .RepoTags}}")) fail("Error response from daemon: the Docker host is busy");
      const [name] = named(image);
      const labels = name ? images[name] : dangling[image];
      if (!labels) fail(`Error response from daemon: No such image: ${image}`);
      const id = name ? idOf(name) : image;
      const format = more[more.indexOf("--format") + 1];
      if (format.includes("{{.Id}}") && format.includes("{{with .")) fail("template parsing error: template: :1:1: map has no entry for key, as .Id reads the raw JSON, which leaves out unset fields");
      const size = (name ? read("image-sizes.json", {})[name] : undefined) ?? 6_500_000_000;
      const afterItsBuild = ["bbbox.image-record", "bbbox.built-as", "bbbox.built-contents"];
      const contents = () => JSON.stringify([layersOf(id).map((layer) => layer.id), read("image-env.json", {})[name] ?? [], Object.entries(labels).filter(([key]) => !afterItsBuild.includes(key)).sort()]);
      const tags = Object.keys(images).filter((tag) => idOf(tag) === id);
      console.log(format === "{{.Id}}" ? id : format === "{{json .RepoTags}}" ? JSON.stringify(tags) : /^(\{\{\.ID\}\} )?\{\{\.Size\}\} \{\{json \.Config\.Labels\}\}\n/.test(format) ? `${format.startsWith("{{.ID}} ") ? `${id} ` : ""}${size} ${JSON.stringify(labels)}\n${contents()}` : JSON.stringify(labels));
    } else if (sub === "history") {
      if (host.failImageHistory) fail("Error response from daemon: the image store could not read the image's history");
      const [name] = named(more.at(-1));
      if (!name) fail(`Error response from daemon: No such image: ${more.at(-1)}`);
      for (const bytes of [0, ...layersOf(idOf(name)).map((layer) => layer.bytes).reverse(), 0]) console.log(bytes);
    } else if (sub === "tag") {
      if (host.failImageTag) fail("Error response from daemon: the image store refused the tag");
      const [source, target] = more;
      const [name] = named(source);
      if (!name) fail(`Error response from daemon: No such image: ${source}`);
      const nextImages = { ...images, [target]: images[name] };
      const nextIds = { ...ids, [target]: idOf(name) };
      const nextDangling = { ...dangling };
      delete nextDangling[idOf(name)];
      if (target in images) {
        const previousId = idOf(target);
        const stillTagged = Object.keys(nextImages).some((tag) => (nextIds[tag] ?? `sha256:${createHash("sha256").update(tag).digest("hex")}`) === previousId);
        if (!stillTagged) nextDangling[previousId] = images[target];
      }
      write("images.json", nextImages);
      write("image-ids.json", nextIds);
      write("dangling-images.json", nextDangling);
    } else if (sub === "rm") {
      const ref = more.at(-1);
      if (host.failImageRmMatching && new RegExp(host.failImageRmMatching).test(ref)) fail(`Error response from daemon: the image store could not remove ${ref}`);
      const names = named(ref);
      if (!names.length) {
        if (!(ref in dangling)) fail(`Error response from daemon: No such image: ${ref}`);
        if (containersOfId(ref) && !more.includes("--force")) fail(`Error response from daemon: conflict: unable to delete ${ref} - image is being used by stopped container`);
        const leftDangling = { ...dangling };
        delete leftDangling[ref];
        write("dangling-images.json", leftDangling);
        console.log(`Deleted: ${ref}`);
        break;
      }
      const gone = ref in images ? [ref] : names;
      const busy = ref in images ? (used([ref]) ? ref : null) : names.find(containersOf) ?? null;
      if (busy && !more.includes("--force")) fail(`Error response from daemon: conflict: unable to delete ${ref} - image is being used by stopped container`);
      const left = { ...images };
      for (const name of gone) delete left[name];
      write("images.json", left);
      console.log(`Untagged: ${gone.join(" ")}`);
    } else if (sub === "ls") {
      const filters = [];
      for (let i = 0; i < more.length; i++) if (more[i] === "--filter") filters.push(more[++i]);
      if (filters.includes("dangling=true")) {
        const install = filters.find((arg) => arg.startsWith("label=bbbox.snapshot.install="))?.split("=").at(-1);
        for (const image of host.snapshotDangling ?? []) if (image.install === install) console.log(image.id);
        for (const [id, labels] of Object.entries(dangling)) {
          if (matchesLabelFilters(labels, filters)) console.log(id);
        }
        break;
      }
      const references = filters.filter((filter) => filter.startsWith("reference=")).map((filter) => new RegExp(`^${filter.slice("reference=".length).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`));
      for (const [name, labels] of Object.entries(images)) {
        if (matchesLabelFilters(labels, filters) && references.every((reference) => reference.test(name))) console.log(name);
      }
    } else if (sub === "prune") {
      const filters = [];
      for (let i = 0; i < more.length; i++) if (more[i] === "--filter") filters.push(more[++i]);
      const snapshotFilter = filters.find((arg) => arg.startsWith("label=bbbox.snapshot.install="));
      if (snapshotFilter && host.failSnapshotPrune) fail("a prune operation is already running");
      if (!snapshotFilter && host.failImagePrune) fail("a prune operation is already running");
      const install = snapshotFilter?.split("=").at(-1);
      if (snapshotFilter && host.snapshotDangling) {
        write("host.json", { ...host, snapshotDangling: (host.snapshotDangling ?? []).filter((image) => image.install !== install || image.inUse) });
      }
      const keptDangling = {};
      for (const [id, labels] of Object.entries(dangling)) {
        const removable = matchesLabelFilters(labels, filters) && !containersOfId(id);
        if (!removable) keptDangling[id] = labels;
      }
      write("dangling-images.json", keptDangling);
      console.log("Total reclaimed space: 0B");
    } else fail(`fake docker: unknown command image ${sub}`, 2);
    break;
  }
  default:
    fail(`fake docker: unknown command ${command}`, 2);
}
