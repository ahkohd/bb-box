import "./check-test-machine.mjs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { command, jobScript, newJobId } from "../src/core/in-box.ts";
import { DockerCli } from "../src/backends/docker/cli.ts";
import { DockerTransport } from "../src/backends/docker/transport.ts";
import { boxFileSum, BOX_FILE_SUM_TIMEOUT_MS } from "../src/core/copy.ts";
import { readFileScript, readFileSummedScript, scriptText, splitSummedRead, writeFileScript, writeFileSummedScript } from "../src/transports/powershell.ts";
import { CommandLine, EndMark, READ_TIMEOUT_MS, endMarked } from "../src/transports/process.ts";
import { waitUntilAnswers } from "../src/transports/ready.ts";
import { openRoute } from "../src/transports/route.ts";
import {
  CA_SIGNATURE_ALGORITHMS,
  CERTIFICATE_ALGORITHMS,
  KeyFile,
  LOGIN_BACKOFF_INITIAL_MS,
  LOGIN_BACKOFF_MAX_MS,
  LoginBackoff,
  RenewingSshAccess,
  Ssh,
  SshError,
  SshTransport,
  certificateNeedsRenewal,
  generateKeyPair,
  knownHostsEntries,
  publicKey,
  quote,
} from "../src/transports/ssh.ts";
import { TransportError, type CommandTransport } from "../src/transports/types.ts";
import { at, FAKE_SSH_BINARY, fakeSsh, tempDir } from "./helpers.ts";

test("ssh dials once with a 2 s connect timeout and accepts a fresh box's first host key", () => {
  const ssh = new Ssh({ keyPath: "/k" });
  const args = ssh.args(at("192.0.2.5"), "uname -a");
  const joined = args.join(" ");
  assert.match(joined, /-p 22 /);
  assert.match(joined, /ConnectTimeout=2/);
  assert.match(joined, /ConnectionAttempts=1/);
  assert.match(joined, /BatchMode=yes/);
  assert.match(joined, /ServerAliveInterval=5 -o ServerAliveCountMax=6/, "a box that dies unseen ends the connection within about 35 s, and a link that stalls for 30 s keeps it");
  assert.match(joined, /StrictHostKeyChecking=no/);
  assert.match(joined, /UserKnownHostsFile=\/dev\/null/);
  assert.doesNotMatch(joined, /ProxyCommand/);
  assert.deepEqual(args.slice(-3), ["box@192.0.2.5", "--", "uname -a"]);
});

test("pinned host keys are checked against the known_hosts file", () => {
  const access = { ...at("192.0.2.5"), port: 2222, hostKeys: ["192.0.2.5 ssh-ed25519 AAAA"] };
  assert.throws(() => new Ssh({ keyPath: "/k" }).args(access, "true"), /no known_hosts file/);
  const joined = new Ssh({ keyPath: "/k", knownHostsPath: "/known" }).args(access, "true").join(" ");
  assert.match(joined, /-p 2222 /);
  assert.match(joined, /StrictHostKeyChecking=yes -o UserKnownHostsFile=\/known/);
});

/** An ssh stand-in that logs each dial and runs ProxyCommand after expanding %h, %p and %% as OpenSSH does. */
const CHAIN_SSH = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const option = (name) => args.find((arg, i) => args[i - 1] === "-o" && arg.startsWith(name + "="))?.slice(name.length + 1);
const port = args[args.indexOf("-p") + 1];
const forward = args.includes("-W") ? " -W " + args[args.indexOf("-W") + 1] : "";
const target = args.filter((arg) => /^[\\w.-]+@[\\w.-]+$/.test(arg)).at(-1);
appendFileSync(process.env.CHAIN_LOG, target + ":" + port + forward + "\\n");
const proxy = option("ProxyCommand");
if (proxy) {
  const host = target.split("@")[1];
  const expanded = proxy.replace(/%(.)/g, (_, c) => (c === "h" ? host : c === "p" ? port : c === "%" ? "%" : "%" + c));
  process.exit(spawnSync("sh", ["-c", expanded], { stdio: "inherit" }).status ?? 1);
}
`;

test("a jump host is reached with the same key and options, and nested jumps dial in turn", () => {
  const dir = tempDir("ssh-chain");
  const binary = join(dir, "ssh");
  writeFileSync(binary, CHAIN_SSH, { mode: 0o755 });
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const ssh = new Ssh({ keyPath: "/k", binary });
  const bastion = { host: "bastion.example", port: 22, user: "jump", hostKeys: [] };
  const mac = { host: "mac.example", port: 2200, user: "admin", hostKeys: [], jump: bastion };
  const args = ssh.args({ ...at("10.0.0.5"), jump: mac }, "true");
  const log = join(dir, "log");
  execFileSync(binary, args, { env: { ...process.env, CHAIN_LOG: log } });
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    "box@10.0.0.5:22",
    "admin@mac.example:2200 -W 10.0.0.5:22",
    "jump@bastion.example:22 -W mac.example:2200",
  ]);
  const proxy = args.find((arg) => arg.startsWith("ProxyCommand="))!;
  assert.match(proxy, /'-i' '\/k'/, "the jump uses the same key");
});

test("a route to a port in the box is ssh -W", async () => {
  const ssh = new Ssh({ keyPath: "/k", binary: "ssh" });
  const route = await new SshTransport(ssh, at("192.0.2.5"), "linux").route(5900);
  assert.equal(route.type, "command");
  assert.deepEqual(route.type === "command" && route.argv.slice(-3), ["-W", "127.0.0.1:5900", "box@192.0.2.5"]);
  assert.ok(route.type === "command" && route.argv.includes("ExitOnForwardFailure=yes"));
});

test("run passes stdin, returns output and the exit code", async () => {
  const { ssh } = fakeSsh();
  const result = await ssh.run(at("192.0.2.5"), "tr a-z A-Z; echo oops >&2; exit 3", { stdin: "hello" });
  assert.equal(result.stdout, "HELLO");
  assert.equal(result.stderr, "oops\n");
  assert.equal(result.exitCode, 3);
  assert.equal(result.timedOut, false);
});

test("run stops at the timeout", async () => {
  const { ssh } = fakeSsh();
  const result = await ssh.run(at("192.0.2.5"), "sleep 5", { timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.ok(result.durationMs < 3_000);
});

test("long output keeps its head and tail", async () => {
  const { ssh } = fakeSsh();
  const result = await ssh.run(at("192.0.2.5"), "seq 1 20000", { maxOutputBytes: 1000 });
  assert.equal(result.truncated, true);
  assert.match(result.stdout, /^1\n2\n/);
  assert.match(result.stdout, /output truncated/);
  assert.match(result.stdout, /20000\n$/);
});

test("files go in and come out byte for byte", async () => {
  const { ssh, home } = fakeSsh();
  const data = Buffer.from([0, 1, 2, 255, 10, 39, 34]);
  await ssh.writeFile(at("192.0.2.6"), "dir with space/it's.bin", data, { mode: "0600" });
  const written = join(home("192.0.2.6"), "dir with space/it's.bin");
  assert.deepEqual(readFileSync(written), data);
  assert.equal(statSync(written).mode & 0o777, 0o600);
  assert.deepEqual(await ssh.readFile(at("192.0.2.6"), "dir with space/it's.bin", { maxBytes: 100 }), data);
  await assert.rejects(ssh.readFile(at("192.0.2.6"), "dir with space/it's.bin", { maxBytes: 3 }), /larger than 3 bytes/);
  await assert.rejects(ssh.readFile(at("192.0.2.6"), "missing", { maxBytes: 3 }), SshError);
});

test("waitUntilAnswers dials every second until the box answers", async () => {
  const { ssh, upAfter } = fakeSsh();
  upAfter("192.0.2.7", 2);
  const pauses: number[] = [];
  const ready = await waitUntilAnswers(new SshTransport(ssh, at("192.0.2.7"), "linux"), {
    timeoutMs: 10_000,
    sleep: async (ms) => {
      pauses.push(ms);
    },
  });
  assert.equal(ready, true);
  assert.equal(pauses.length, 2);
  for (const pause of pauses) assert.ok(pause <= 1_000 && pause > 500);
});

test("waitUntilAnswers gives up at the deadline", async () => {
  const { ssh, down } = fakeSsh();
  down("192.0.2.8");
  assert.equal(await waitUntilAnswers(new SshTransport(ssh, at("192.0.2.8"), "linux"), { timeoutMs: 0, sleep: async () => {} }), false);
});

test("the SSH transport reports an unreachable box", async () => {
  const { ssh, down } = fakeSsh();
  const up = new SshTransport(ssh, at("192.0.2.9"), "linux");
  assert.equal((await up.run("exit 255")).exitCode, 255);
  down("192.0.2.10");
  const gone = new SshTransport(ssh, at("192.0.2.10"), "linux");
  await assert.rejects(gone.run("true"), (error: unknown) => error instanceof TransportError && error.code === "unreachable");
  await assert.rejects(gone.readFile("x", { maxBytes: 10 }), (error: unknown) => error instanceof TransportError && error.code === "unreachable");
});

test("a box whose link dropped a command but answers again within the lost wait is not unreachable (#707)", async () => {
  const { ssh, upAfter, log } = fakeSsh({ lostWaitMs: 4_000 });
  const box = new SshTransport(ssh, at("192.0.2.11"), "linux");
  // The command's own dial and the first probe fail; the second probe answers.
  upAfter("192.0.2.11", 2);
  const result = await box.run("true");
  assert.equal(result.exitCode, 255, "the command's result stands");
  assert.equal(log().filter((entry) => entry.target.endsWith("192.0.2.11")).length, 3, "the command, a probe that failed and one that answered");
});

test("a Windows box runs each script in PowerShell, base64-encoded, so no quote reaches its command line", async () => {
  const { ssh, log, windows } = fakeSsh();
  windows("192.0.2.30");
  const box = new SshTransport(ssh, at("192.0.2.30"), "windows");
  const script = `echo "it's" \`printf %s ok\`; cat; exit 3`;
  const result = await box.run(script, { stdin: new TextEncoder().encode("in") });
  assert.deepEqual([result.exitCode, result.stdout], [3, "it's ok\nin"]);
  const [entry] = log();
  assert.doesNotMatch(entry!.command, /["`]/);
  assert.match(entry!.command, /^\$ProgressPreference='SilentlyContinue';.*;exit 0$/);
  assert.match(entry!.command, /if\(\$PSStyle\)\{\$PSStyle\.OutputRendering='PlainText'\}/, "output has no colours");
  assert.match(entry!.command, /;function Start-Detached\{.*\$env:ComSpec.* >'\+\$q\+\$o\+\$q\+' 2>&1'.*else\{\$r\.ProcessId\}\};\$global:LASTEXITCODE=0;& \(\[scriptblock\]::Create\(/, "the script can start commands outside its job");
  assert.match(entry!.command, /;function Start-Detached\{.*ProcessStartupInformation=\(New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @\{ShowWindow=\[uint16\]0\}\)\};/, "its cmd starts with no window, in the desktop session too (#916)");
  const encoded = /FromBase64String\('([^']+)'\)/.exec(entry!.command)![1]!;
  assert.equal(Buffer.from(encoded, "base64").toString("utf8"), `${script}\nif(-not $?){if($LASTEXITCODE){exit $LASTEXITCODE};exit 1}`);
  assert.equal(await box.probe(), true);
  assert.equal(log()[1]!.command, "exit 0", "the probe has no end marks, which are sh's");
});

test("a script too long for Windows' command line goes to a file in the box first", async () => {
  const { ssh, log, home, windows } = fakeSsh();
  windows("192.0.2.31");
  const box = new SshTransport(ssh, at("192.0.2.31"), "windows");
  const script = `: ${"x".repeat(40_000)}\ncat; exit 4`;
  const result = await box.run(script, { stdin: new TextEncoder().encode("in") });
  assert.deepEqual([result.exitCode, result.stdout, result.stderr], [4, "in", ""]);
  const entries = log();
  assert.equal(entries.length, 2);
  assert.ok(entries.every((entry) => entry.command.length < 4_000), "the script is not on the command line");
  const name = /'(bb-box-[0-9a-f]{16}\.ps1)'/.exec(entries[0]!.command)![1];
  assert.equal(/'(bb-box-[0-9a-f]{16}\.ps1)'/.exec(entries[1]!.command)![1], name);
  assert.deepEqual(readdirSync(join(home("192.0.2.31"), "tmp")), [], "the staged script is deleted before it runs");

  const output: string[] = [];
  const streamed = await box.stream(script, { stdin: new TextEncoder().encode("on"), onOutput: (chunk) => output.push(Buffer.from(chunk).toString()) });
  assert.deepEqual([streamed.exitCode, output.join("")], [4, "on"]);
});

test("a long script whose staging fails gives the staging's result", async () => {
  const { ssh, log, down, windows } = fakeSsh();
  windows("192.0.2.32");
  down("192.0.2.32");
  const result = await ssh.run(at("192.0.2.32"), `: ${"x".repeat(40_000)}`, {}, "windows");
  assert.equal(result.exitCode, 255);
  assert.match(result.stderr, /Connection refused/);
  assert.equal(log().length, 1, "the script is not run");
  const output: string[] = [];
  const streamed = await ssh.stream(at("192.0.2.32"), `: ${"x".repeat(40_000)}`, { onOutput: (chunk, from) => output.push(`${from}: ${Buffer.from(chunk).toString()}`) }, "windows");
  assert.equal(streamed.exitCode, 255);
  assert.match(output.join(""), /^stderr: ssh: connect to host 192\.0\.2\.32 port 22: Connection refused/);
});

test("a command spawned on a Windows box runs in PowerShell, with its stdin and stdout as the channel", async () => {
  const { ssh, log, windows, down } = fakeSsh();
  windows("192.0.2.33");
  const channel = await new SshTransport(ssh, at("192.0.2.33"), "windows").spawn("cat");
  const writer = channel.writable.getWriter();
  await writer.write(new TextEncoder().encode("ping\n"));
  const reader = channel.readable.getReader();
  const { value } = await reader.read();
  assert.equal(Buffer.from(value!).toString(), "ping\n");
  reader.releaseLock();
  writer.releaseLock();
  await channel.close();
  const [entry] = log();
  assert.match(entry!.command, /^\$ProgressPreference='SilentlyContinue';/);
  const encoded = /FromBase64String\('([^']+)'\)/.exec(entry!.command)![1]!;
  assert.match(Buffer.from(encoded, "base64").toString("utf8"), /^cat\n/);

  // A command too long for the command line is staged first, and a failed staging is an error.
  windows("192.0.2.34");
  down("192.0.2.34");
  await assert.rejects(ssh.spawn(at("192.0.2.34"), `: ${"x".repeat(40_000)}`, undefined, "windows"), (error: unknown) => error instanceof SshError && /could not start: .*Connection refused/.test(error.message));
});

/** A sh stand-in for PowerShell that writes and reads files as BB Box's Windows file copies do, and runs any other script with sh. */
const FILES = String.raw`p=$(printf '%s' "$1" | sed -n "1s/^try{\$p=\$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('\(.*\)');if(\[IO.Directory\].*/\1/p" | sed "s/''/'/g")
sum() { printf '%s %s' "$(sha256sum < "$p" | cut -d' ' -f1)" "$(wc -c < "$p" | tr -d ' ')"; }
case "$1" in
  *OpenStandardInput*Get-FileHash*) mkdir -p "$(dirname "$p")" && cat > "$p" && sum ;;
  *OpenStandardOutput*Get-FileHash*) cat -- "$p" && printf '\n' && sum ;;
  *OpenStandardInput*) mkdir -p "$(dirname "$p")" && cat > "$p" ;;
  *OpenStandardOutput*) cat -- "$p" ;;
  *) exec sh -c "$1" ;;
esac
`;

test("a Windows box's file copies run in PowerShell, with the file's bytes as their stdin and stdout", async () => {
  const { ssh, log, home, windows, powershell, down } = fakeSsh();
  windows("192.0.2.35");
  powershell("192.0.2.35", FILES);
  const box = new SshTransport(ssh, at("192.0.2.35"), "windows");
  const data = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
  await box.writeFile("dir with space/it's.bin", data, { mode: "0600" });
  assert.deepEqual(readFileSync(join(home("192.0.2.35"), "dir with space", "it's.bin")), Buffer.from(data));
  const script = (command: string) => Buffer.from(/FromBase64String\('([^']+)'\)/.exec(command)![1]!, "base64").toString("utf8");
  const [written] = log();
  assert.doesNotMatch(written!.command, /chmod|["`]/, "PowerShell writes the file, and the mode does not apply");
  assert.equal(script(written!.command), scriptText(writeFileScript("dir with space/it's.bin")));
  assert.match(writeFileScript("it's"), /FromPSPath\('it''s'\)/, "a quote in the path is doubled");

  assert.deepEqual(await box.readFile("dir with space/it's.bin", { maxBytes: 512 }), Buffer.from(data));
  assert.equal(script(log()[1]!.command), scriptText(readFileScript("dir with space/it's.bin")));
  await assert.rejects(box.readFile("dir with space/it's.bin", { maxBytes: 100 }), /^SshError: dir with space\/it's.bin is larger than 100 bytes\.$/);
  await assert.rejects(box.readFile("missing.bin", { maxBytes: 100 }), (error: unknown) => error instanceof SshError && /^Could not read missing.bin: exit 1 \(.*No such file/.test(error.message));

  // A path too long for the command line is staged first, and a failed staging is an error.
  windows("192.0.2.36");
  down("192.0.2.36");
  const long = "x".repeat(30_000);
  await assert.rejects(ssh.writeFile(at("192.0.2.36"), long, data, {}, "windows"), (error: unknown) => error instanceof SshError && error.message.startsWith(`Could not write ${long}: exit 255 (ssh: connect to host 192.0.2.36`));
  assert.equal(log().filter((entry) => entry.target === "box@192.0.2.36").length, 1, "the copy is not run");
  down("192.0.2.35");
  await assert.rejects(box.writeFile("x", data), (error: unknown) => error instanceof TransportError && error.code === "unreachable");
});

test("a Windows box's copy gives the file's size and SHA-256 from the same PowerShell, after the bytes it wrote or read, and a Linux box's gives none", async () => {
  const { ssh, log, home, windows, powershell } = fakeSsh();
  windows("192.0.2.37");
  powershell("192.0.2.37", FILES);
  const box = new SshTransport(ssh, at("192.0.2.37"), "windows");
  const data = Uint8Array.from({ length: 700 }, (_, i) => (i * 7) % 256);
  const sum = { sha256: createHash("sha256").update(data).digest("hex"), bytes: data.length };
  assert.deepEqual(await box.writeFileSummed("in dir/it's.bin", data), sum);
  assert.deepEqual(readFileSync(join(home("192.0.2.37"), "in dir", "it's.bin")), Buffer.from(data));
  const script = (command: string) => Buffer.from(/FromBase64String\('([^']+)'\)/.exec(command)![1]!, "base64").toString("utf8");
  assert.equal(log().length, 1, "one command writes and hashes");
  assert.equal(script(log()[0]!.command), scriptText(writeFileSummedScript("in dir/it's.bin")));

  const read = await box.readFileSummed("in dir/it's.bin", { maxBytes: 700 });
  assert.deepEqual(Buffer.from(read!.data), Buffer.from(data));
  assert.deepEqual(read!.sum, sum);
  assert.equal(log().length, 2, "one command reads and hashes");
  assert.equal(script(log()[1]!.command), scriptText(readFileSummedScript("in dir/it's.bin")));
  await assert.rejects(box.readFileSummed("in dir/it's.bin", { maxBytes: 699 }), /^SshError: in dir\/it's.bin is larger than 699 bytes\.$/);

  const ending = Buffer.concat([Buffer.from("ends with what looks like a sum\n" + "a".repeat(64) + " 3"), Buffer.from(`\n${"b".repeat(64)} 37`)]);
  assert.deepEqual(splitSummedRead(ending), { data: ending.subarray(0, ending.length - 68), sum: { sha256: "b".repeat(64), bytes: 37 } }, "only the last line is the sum");
  assert.equal(splitSummedRead(Buffer.from("no sum")), null);

  const linux = new SshTransport(ssh, at("192.0.2.38"), "linux");
  assert.equal(await linux.writeFileSummed("x", data), null);
  assert.equal(await linux.readFileSummed("x", { maxBytes: 10 }), null);
});

test("commands to one box share a connection that BB Box opens once", async () => {
  const { ssh, log, dir } = fakeSsh({ share: true });
  const box = at("192.0.2.20");
  const results = await Promise.all([1, 2, 3].map((n) => ssh.run(box, `echo ${n}`)));
  assert.deepEqual(results.map((result) => result.stdout), ["1\n", "2\n", "3\n"]);
  await ssh.writeFile(box, "f", new TextEncoder().encode("x"));
  assert.equal((await ssh.readFile(box, "f", { maxBytes: 10 })).toString(), "x");
  assert.equal(await ssh.probe(box), true);

  const entries = log();
  const masters = entries.filter((entry) => entry.control === "master");
  assert.equal(masters.length, 1, "one shared connection");
  const path = masters[0]!.args.find((arg) => arg.startsWith("ControlPath="))!;
  assert.ok(path.startsWith(`ControlPath=${join(dir, "shared")}/`));
  assert.ok(masters[0]!.args.includes("ControlMaster=yes") && masters[0]!.args.includes("ControlPersist=120s"));
  const commands = entries.filter((entry) => !entry.control);
  assert.equal(commands.length, 6);
  for (const entry of commands.slice(0, 5)) assert.ok(entry.args.includes("ControlMaster=no") && entry.args.includes(path), entry.command);
  assert.ok(!commands[5]!.args.some((arg) => arg.startsWith("ControlPath=")), "a probe dials afresh");

  // Another box gets its own connection; forget closes only this box's.
  await ssh.run(at("192.0.2.21"), "true");
  await ssh.forget(box);
  assert.deepEqual(
    log().filter((entry) => entry.control === "exit").map((entry) => [entry.target, entry.args.includes(path)]),
    [["box@192.0.2.20", true]],
  );
  await ssh.run(box, "true");
  assert.equal(log().filter((entry) => entry.control === "master" && entry.target === "box@192.0.2.20").length, 2, "a forgotten box's next command opens a new connection");
  await ssh.dispose();
  assert.deepEqual(log().filter((entry) => entry.control === "exit").map((entry) => entry.target).sort(), ["box@192.0.2.20", "box@192.0.2.20", "box@192.0.2.21"]);
});

test("a terminal opens on the box's shared connection, with no handshake of its own (#916)", async () => {
  const { ssh, log, dir } = fakeSsh({ share: true });
  const box = at("192.0.2.20");
  await ssh.run(box, "true");
  const terminal = await ssh.terminal(box, { cols: 80, rows: 24 });
  const opened = () => log().find((entry) => (entry as { interactive?: boolean }).interactive);
  for (let tries = 0; tries < 100 && !opened(); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  await terminal.close();
  const entries = log();
  const path = entries.find((entry) => entry.control === "master")!.args.find((arg) => arg.startsWith("ControlPath="))!;
  assert.ok(path.startsWith(`ControlPath=${join(dir, "shared")}/`));
  const shell = opened();
  assert.ok(shell, JSON.stringify(entries));
  assert.ok(shell.args.includes("ControlMaster=no") && shell.args.includes(path), "on the shared connection, not a handshake of its own");
  assert.equal(entries.filter((entry) => entry.control === "master").length, 1);
  await ssh.dispose();
});

test("forget closes only its own box's connection, when boxes behind one host share a user and address", async () => {
  const { ssh, log } = fakeSsh({ share: true });
  const vm = (port: number, mac: string) => ({ host: "127.0.0.1", port, user: "box", hostKeys: [], jump: at(mac) });
  const boxes = [vm(50001, "192.0.2.40"), vm(50002, "192.0.2.40"), vm(50001, "192.0.2.41")];
  for (const box of boxes) await ssh.run(box, "true");
  const paths = log()
    .filter((entry) => entry.control === "master")
    .map((entry) => entry.args.find((arg) => arg.startsWith("ControlPath="))!);
  assert.equal(new Set(paths).size, 3, "a connection each");
  const closed = () => log().filter((entry) => entry.control === "exit").map((entry) => entry.args.find((arg) => arg.startsWith("ControlPath="))!);
  await ssh.forget(boxes[0]!);
  assert.deepEqual(closed(), [paths[0]]);
  await ssh.dispose();
});

test("no more than 8 commands share a connection, and the rest dial alone", async () => {
  const { ssh, log } = fakeSsh({ share: true });
  const box = at("192.0.2.22");
  await Promise.all(Array.from({ length: 10 }, (_, n) => ssh.run(box, `sleep 0.3; echo ${n}`)));
  const commands = log().filter((entry) => !entry.control);
  assert.equal(commands.filter((entry) => entry.args.includes("ControlMaster=no")).length, 8);
  assert.equal(commands.filter((entry) => !entry.args.some((arg) => arg.startsWith("ControlPath="))).length, 2);
});

test("a box that cannot be reached gets no shared connection for 5 s, and SSH's own failure retires one", async () => {
  const { ssh, log, down } = fakeSsh({ share: true });
  const box = at("192.0.2.23");
  down("192.0.2.23");
  assert.equal((await ssh.run(box, "true")).exitCode, 255);
  assert.equal((await ssh.run(box, "true")).exitCode, 255);
  let entries = log();
  assert.equal(entries.filter((entry) => entry.control === "master").length, 1, "one try at a shared connection");
  assert.ok(entries.filter((entry) => !entry.control).every((entry) => !entry.args.some((arg) => arg.startsWith("ControlPath="))), "commands dial alone");

  const up = at("192.0.2.24");
  await ssh.run(up, "true");
  assert.equal((await ssh.run(up, "exit 255")).exitCode, 255);
  await ssh.run(up, "true");
  entries = log().filter((entry) => entry.target === "box@192.0.2.24");
  const paths = entries.filter((entry) => entry.control === "master").map((entry) => entry.args.find((arg) => arg.startsWith("ControlPath=")));
  assert.equal(paths.length, 2, "exit 255 retires the connection");
  assert.notEqual(paths[0], paths[1]);
  await ssh.dispose();
});

/** The sockets of the shared connections BB Box opened to `target`, in order. */
function sockets(entries: ReturnType<ReturnType<typeof fakeSsh>["log"]>, target: string): string[] {
  return entries
    .filter((entry) => entry.control === "master" && entry.target === target)
    .map((entry) => entry.args.find((arg) => arg.startsWith("ControlPath="))!.slice("ControlPath=".length));
}

test("a shared connection whose socket has gone, as when its box restarts, gives way to a new one", async () => {
  const { ssh, log } = fakeSsh({ share: true });
  const box = at("192.0.2.25");
  await ssh.run(box, "true");
  const [ended] = sockets(log(), "box@192.0.2.25");
  rmSync(ended!);
  assert.equal((await ssh.run(box, "echo 1")).stdout, "1\n");
  const [, next] = sockets(log(), "box@192.0.2.25");
  assert.ok(next && next !== ended, "a new shared connection");
  assert.ok(log().at(-1)!.args.includes(`ControlPath=${next}`), "the command used the new connection");
  await ssh.dispose();
  assert.deepEqual(log().filter((entry) => entry.control === "exit").map((entry) => entry.args.includes(`ControlPath=${next}`)), [true], "only the live one is closed");
});

test("a command that times out retires its shared connection, and forget and dispose close retired ones", async () => {
  const { ssh, log } = fakeSsh({ share: true });
  const box = at("192.0.2.26");
  await ssh.run(box, "true");
  assert.equal((await ssh.run(box, "sleep 5", { timeoutMs: 200 })).timedOut, true);
  await ssh.run(box, "true");
  const paths = sockets(log(), "box@192.0.2.26");
  assert.equal(paths.length, 2, "the timeout retired the first connection");
  const closed = () => log().filter((entry) => entry.control === "exit").map((entry) => entry.args.find((arg) => arg.startsWith("ControlPath="))!.slice("ControlPath=".length));
  await ssh.forget(box);
  assert.deepEqual(closed().sort(), [...paths].sort(), "forget closes the retired connection too");

  // A connection retired by a write that timed out is closed when BB Box stops.
  const other = at("192.0.2.27");
  await ssh.run(other, "true");
  await assert.rejects(ssh.writeFile(other, "f", new Uint8Array(), { timeoutMs: 1 }), /timed out/);
  await ssh.run(other, "true");
  const otherPaths = sockets(log(), "box@192.0.2.27");
  assert.equal(otherPaths.length, 2);
  await ssh.dispose();
  assert.deepEqual(closed().sort(), [...paths, ...otherPaths].sort());
});

test("the ready check opens the shared connection, which the box's next command uses", async () => {
  const { ssh, log, down } = fakeSsh({ share: true });
  const box = new SshTransport(ssh, at("192.0.2.28"), "linux");
  assert.equal(await box.answers(), true);
  await box.run("true");
  const [path] = sockets(log(), "box@192.0.2.28");
  const commands = log().filter((entry) => !entry.control && entry.target === "box@192.0.2.28");
  assert.equal(commands.length, 2);
  for (const entry of commands) assert.ok(entry.args.includes(`ControlPath=${path}`));
  down("192.0.2.29");
  assert.equal(await new SshTransport(ssh, at("192.0.2.29"), "linux").answers(), false);
  await ssh.dispose();
});

test("a command waits for a slow shared connection no longer than its timeout, or until aborted, then dials alone", async () => {
  const { ssh, log, holdShare } = fakeSsh({ share: true });
  const box = at("192.0.2.30");
  const commands = () => log().filter((entry) => !entry.control && entry.target === "box@192.0.2.30");
  const shared = (entry: { args: string[] }) => entry.args.some((arg) => arg.startsWith("ControlPath="));
  const open = holdShare("192.0.2.30");
  const started = Date.now();
  assert.equal((await ssh.run(box, "echo 1", { timeoutMs: 1_000 })).stdout, "1\n");
  assert.ok(Date.now() - started < 3_000, "it stopped waiting at its timeout");
  assert.equal(shared(commands()[0]!), false, "it dialled alone");

  const controller = new AbortController();
  const aborted = ssh.run(box, "echo 2", { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("released")), 50);
  await assert.rejects(aborted, /released/);
  assert.equal(commands().length, 1, "an aborted command does not dial");

  open();
  assert.equal((await ssh.run(box, "echo 3")).stdout, "3\n");
  assert.equal(shared(commands().at(-1)!), true, "once it opens, commands use it");
  await ssh.dispose();
});

test("stream passes output on as it arrives", async () => {
  const { ssh } = fakeSsh();
  const chunks: Record<string, string> = { stdout: "", stderr: "" };
  const result = await new SshTransport(ssh, at("192.0.2.9"), "linux").stream("echo one; echo two >&2; exit 4", {
    onOutput: (chunk, from) => (chunks[from] += Buffer.from(chunk).toString("utf8")),
  });
  assert.equal(result.exitCode, 4);
  assert.deepEqual(chunks, { stdout: "one\n", stderr: "two\n" });
});

test("the end mark is found across chunks, and output that only looks like it passes through", () => {
  const text = (chunk: Buffer) => chunk.toString("utf8");
  const split = new EndMark("<end>:");
  assert.equal(text(split.push(Buffer.from("out"))), "out");
  assert.equal(text(split.push(Buffer.from("put<e"))), "put", "a possible start of the mark is held back");
  assert.equal(text(split.push(Buffer.from("nd>:1"))), "");
  assert.equal(split.status, null, "the status is read up to its newline");
  assert.equal(text(split.push(Buffer.from("7\nlate"))), "");
  assert.equal(split.status, 17);
  assert.equal(text(split.push(Buffer.from("later"))), "", "output after the mark is dropped");

  const lookalike = new EndMark("<end>:");
  assert.equal(text(lookalike.push(Buffer.from("a<en"))), "a");
  assert.equal(text(lookalike.push(Buffer.from("d but not"))), "<end but not");
  assert.equal(text(lookalike.push(Buffer.from("x<"))), "x");
  assert.equal(text(lookalike.rest()), "<", "what was held back is output after all when the stream ends");
  assert.equal(lookalike.status, null);
});

/** A web server that keeps running, and writes its pid and port in its working directory. */
const SERVER = `import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
writeFileSync("server.pid", String(process.pid));
const server = createServer((_, response) => response.end("still here"));
server.listen(0, "127.0.0.1", () => writeFileSync("server.port", String(server.address().port)));
`;

test("run returns when the script's shell exits, and a server the script left in the background keeps running", async (t) => {
  const { ssh, home } = fakeSsh();
  const node = quote(process.execPath);
  // Each shell holds the session's output open until the server stops: a
  // subshell waiting for it, or bash's for a backgrounded list, as in the
  // form box_run's hints recommend.
  const forms = [`(nohup ${node} server.mjs >server.log 2>&1; echo stopped >>server.log) & echo started`];
  if (existsSync("/bin/bash")) forms.push(`bash -c ${quote(`cd web && nohup ${node} server.mjs >server.log 2>&1 &`)}; echo started`);
  for (const [index, form] of forms.entries()) {
    const host = `192.0.2.${20 + index}`;
    const web = join(home(host), "web");
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, "server.mjs"), SERVER);
    const started = Date.now();
    const result = await ssh.run(at(host), index ? form : `cd web && ${form}`, { timeoutMs: 20_000 });
    const pid = join(web, "server.pid");
    t.after(() => {
      if (existsSync(pid)) process.kill(Number(readFileSync(pid, "utf8")));
    });
    assert.deepEqual({ exitCode: result.exitCode, stdout: result.stdout, timedOut: result.timedOut }, { exitCode: 0, stdout: "started\n", timedOut: false }, form);
    assert.ok(Date.now() - started < 5_000, `run returned at once: ${form}`);
    const port = join(web, "server.port");
    for (let wait = 0; !existsSync(port) && wait < 100; wait++) await new Promise((resolve) => setTimeout(resolve, 50));
    const response = await fetch(`http://127.0.0.1:${readFileSync(port, "utf8")}/`);
    assert.equal(await response.text(), "still here", `the server answers after run returned: ${form}`);
  }
});

test("output a background process writes after the script's shell exits is not waited for", async () => {
  const { ssh } = fakeSsh();
  const result = await ssh.run(at("192.0.2.30"), "(sleep 3; echo late) & echo now", { timeoutMs: 20_000 });
  assert.equal(result.stdout, "now\n");
  assert.ok(result.durationMs < 2_500, "run returned before the background process wrote");
});

test("a script that prints the command lines in the box, as ps aux does, runs to its end", async () => {
  const line = new CommandLine({ argv: (script) => ["sh", "-c", script] });
  const result = await line.run('echo one; ps -o args= -p "$PPID"; echo two; exit 3', { timeoutMs: 10_000 });
  assert.match(result.stdout, /^one\n.*bb_box_status.*\ntwo\n$/s, "the wrapper's own command line is output, not its end");
  assert.equal(result.exitCode, 3);
});

test("a file read whose connection ends before its output's end mark fails, rather than give part of the file as all of it", async () => {
  const lostTail = (script: string): [string, ...string[]] => {
    const [first, second] = [...script.matchAll(/printf '%s%s%s\\n' '([^']*)' '([^']*)'/g)][0]!.slice(1);
    return ["sh", "-c", `printf 'the first part'; printf '%s0\\n' ${quote(`${first}${second}`)} >&2`];
  };
  const line = new CommandLine({ argv: lostTail });
  await assert.rejects(
    line.readFile("/tmp/file", { maxBytes: 1024, timeoutMs: 10_000 }),
    (error: unknown) =>
      error instanceof Error &&
      /Could not read \/tmp\/file: the connection ended before all of it arrived\.$/.test(error.message) &&
      !/Try again/.test(error.message),
  );
  const whole = new CommandLine({ argv: (script) => ["sh", "-c", script] });
  assert.equal((await whole.readFile("/dev/null", { maxBytes: 1024, timeoutMs: 10_000 })).length, 0);
});

test("a timeout ends a run whose command line exited while something it started holds the output", async () => {
  // Without an end mark, as for PowerShell, a run waits for its output to close.
  const line = new CommandLine({ argv: (script) => ["sh", "-c", script], posix: false });
  const result = await line.run("(sleep 3; echo late) & echo now", { timeoutMs: 300 });
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout, "now\n");
  assert.ok(result.durationMs < 2_500, "the run did not wait for the background process");
});

test("generateKeyPair makes an ed25519 key", async () => {
  const pair = await generateKeyPair();
  assert.match(pair.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
  assert.match(pair.publicKey, /^ssh-ed25519 \S+ bb-box$/);
});

test("a disposed Ssh opens no shared connection, so no socket comes into its folder after it closes its own (F-14)", async () => {
  const { ssh, log, dir } = fakeSsh({ share: true });
  const box = at("192.0.2.20");
  await ssh.run(box, "true");
  await ssh.dispose();
  const masters = () => log().filter((entry) => entry.control === "master").length;
  assert.equal(masters(), 1);
  assert.equal((await ssh.run(box, "echo late")).stdout, "late\n", "a late command dials alone");
  assert.equal(masters(), 1);
  assert.deepEqual(readdirSync(join(dir, "shared")), []);
});

test("the key file's dispose removes the shared connections' folder while sockets still come into it (F-14)", async () => {
  for (let round = 0; round < 3; round++) {
    const keys = new KeyFile();
    const share = await keys.shareDir();
    for (let i = 0; i < 200; i++) writeFileSync(join(share, `old-${i}`), "");
    const writer = spawn("/bin/sh", ["-c", 'i=0; while [ $i -lt 3000 ]; do : >"$1/new-$i" 2>/dev/null || exit 0; i=$((i + 1)); done', "sh", share], { stdio: "ignore" });
    const writing = new Promise((resolve) => writer.on("exit", resolve));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await keys.dispose();
    await writing;
    if (existsSync(share)) await rm(share, { recursive: true, force: true });
  }
});

test("a disposed key file makes no folder again, so a backend's late task cannot open a connection into the one being removed (F-14)", async () => {
  const keys = new KeyFile();
  const share = await keys.shareDir();
  await keys.dispose();
  assert.equal(existsSync(share), false);
  await assert.rejects(keys.shareDir(), /bb-box is stopping, so it opens no new SSH connection/);
  await assert.rejects(keys.path("key"), SshError);
  await assert.rejects(keys.knownHosts(["192.0.2.5 ssh-ed25519 AAAA"]), SshError);
});

test("parallel ssh commands append whole JSON lines to the log", async () => {
  const dir = tempDir("ssh-log");
  writeFileSync(join(dir, "log"), "");
  const command = "x".repeat(20_000);
  await Promise.all(
    Array.from({ length: 8 }, () => new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [FAKE_SSH_BINARY, "box@192.0.2.5", "--", command], { env: { ...process.env, FAKE_SSH_DIR: dir } });
      child.on("exit", () => resolve());
    })),
  );
  const lines = readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 8);
  for (const line of lines) assert.equal((JSON.parse(line) as { command: string }).command, command);
});

test("a fake ssh writes the log when the lock's owner is dead, and waits while that owner lives", async (t) => {
  const dir = tempDir("ssh-log-lock");
  writeFileSync(join(dir, "log"), "");
  const lock = join(dir, "log.lock");
  const gone = spawn("sleep", ["0"], { stdio: "ignore" });
  await new Promise((resolve) => gone.on("exit", resolve));
  writeFileSync(lock, String(gone.pid));
  const env = { ...process.env, FAKE_SSH_DIR: dir };
  const dial = (host: string) =>
    new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [FAKE_SSH_BINARY, `box@${host}`, "--", "true"], { env });
      child.on("exit", (code) => resolve(code));
    });
  assert.equal(await dial("192.0.2.40"), 0);
  assert.equal(existsSync(lock), false, "a dead owner's lock is taken and released");
  const lines = readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  assert.equal((JSON.parse(lines[0]!) as { target: string }).target, "box@192.0.2.40");

  const holder = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => holder.kill("SIGKILL"));
  writeFileSync(lock, String(holder.pid));
  let finished = false;
  const waiting = dial("192.0.2.41").then((code) => {
    finished = true;
    return code;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(finished, false, "a live owner keeps the lock");
  assert.equal(readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean).length, 1);
  holder.kill("SIGKILL");
  assert.equal(await waiting, 0);
  assert.equal(existsSync(lock), false);
  const after = readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean);
  assert.equal(after.length, 2);
  assert.equal((JSON.parse(after[1]!) as { target: string }).target, "box@192.0.2.41");
});

test("quote survives single quotes", () => {
  assert.equal(execFileSync("sh", ["-c", `printf %s ${quote("it's a \"test\" $HOME")}`], { encoding: "utf8" }), `it's a "test" $HOME`);
});

test("the key file is private and yields its public key", async () => {
  const dir = tempDir("key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "k")]);
  const keys = new KeyFile();
  const path = await keys.path(readFileSync(join(dir, "k"), "utf8").trim());
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(await keys.path(readFileSync(join(dir, "k"), "utf8")), path);
  const pub = await publicKey(path);
  assert.match(pub!, /^ssh-ed25519 \S+ bb-box$/);
  assert.equal(pub!.split(" ")[1], readFileSync(join(dir, "k.pub"), "utf8").split(" ")[1]);
  const known = await keys.knownHosts(["192.0.2.5 ssh-ed25519 AAAA", ""]);
  assert.equal(readFileSync(known, "utf8"), "192.0.2.5 ssh-ed25519 AAAA\n");
  assert.equal(statSync(known).mode & 0o777, 0o600);
  await keys.dispose();
});

test("existing backends get byte-identical ssh options", () => {
  const unpinned = new Ssh({ keyPath: "/k" }).options(at("192.0.2.5"));
  assert.deepEqual(unpinned, [
    "-p", "22",
    "-i", "/k",
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=2",
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "LogLevel=ERROR",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=6",
  ]);

  const pinned = new Ssh({ keyPath: "/k", knownHostsPath: "/known" }).options({
    host: "192.0.2.5",
    port: 2222,
    user: "box",
    hostKeys: ["[192.0.2.5]:2222 ssh-ed25519 AAAA"],
  });
  assert.deepEqual(pinned, [
    "-p", "2222",
    "-i", "/k",
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=2",
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "UserKnownHostsFile=/known",
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "LogLevel=ERROR",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=6",
  ]);
});

test("ssh options carry CertificateFile, certificate algorithms, host CA lines and jump known_hosts", async () => {
  const keys = new KeyFile();
  const certPath = await keys.certificate("ssh-ed25519-cert-v01@openssh.com AAAA");
  const lines = [
    ...knownHostsEntries({ host: "192.0.2.5", port: 22, hostAuthorities: ["ssh-ed25519 AAAA"] }),
    ...knownHostsEntries({ host: "bastion.example.com", port: 2222, hostKeys: ["ssh-ed25519 BBBB"] }),
  ];
  assert.deepEqual(lines, ["@cert-authority 192.0.2.5 ssh-ed25519 AAAA", "[bastion.example.com]:2222 ssh-ed25519 BBBB"]);
  const knownHostsPath = await keys.knownHosts(lines);
  assert.equal(statSync(certPath).mode & 0o777, 0o600);

  const options = new Ssh({ keyPath: "/k", binary: "ssh" }).options({
    host: "192.0.2.5",
    port: 22,
    user: "box",
    hostKeys: [],
    hostAuthorities: ["ssh-ed25519 AAAA"],
    knownHostsPath,
    certificatePath: certPath,
    jump: {
      host: "bastion.example.com",
      port: 2222,
      user: "jump",
      hostKeys: ["[bastion.example.com]:2222 ssh-ed25519 BBBB"],
      knownHostsPath,
    },
  });
  assert.ok(options.includes(`CertificateFile=${certPath}`));
  assert.ok(options.includes(`PubkeyAcceptedAlgorithms=+${CERTIFICATE_ALGORITHMS}`));
  assert.ok(options.includes(`HostKeyAlgorithms=+${CERTIFICATE_ALGORITHMS}`));
  assert.ok(options.includes(`CASignatureAlgorithms=+${CA_SIGNATURE_ALGORITHMS}`));
  assert.ok(options.includes(`UserKnownHostsFile=${knownHostsPath}`));
  const proxy = options.find((arg) => arg.startsWith("ProxyCommand="))!;
  assert.ok(proxy.includes(`CertificateFile=${certPath}`));
  assert.ok(proxy.includes(`UserKnownHostsFile=${knownHostsPath}`));
  assert.ok(proxy.includes("StrictHostKeyChecking=yes"));
  await keys.dispose();
});

test("certificateNeedsRenewal and RenewingSshAccess renew at one third life left or 5 minutes before end", async () => {
  const start = Date.parse("2030-01-01T00:00:00Z");
  assert.equal(certificateNeedsRenewal(start, start + 60 * 60_000, start + 39 * 60_000), false);
  assert.equal(certificateNeedsRenewal(start, start + 60 * 60_000, start + 40 * 60_000), true);
  assert.equal(certificateNeedsRenewal(start, start + 12 * 60_000, start + 6 * 60_000), false);
  assert.equal(certificateNeedsRenewal(start, start + 12 * 60_000, start + 7 * 60_000), true);

  let now = start;
  let renewals = 0;
  const renewing = new RenewingSshAccess({
    initial: { access: { ...at("192.0.2.5"), certificatePath: "/cert-1" }, issuedAt: start, until: start + 30 * 60_000 },
    now: () => now,
    renew: async () => {
      renewals++;
      return { access: { ...at("192.0.2.5"), certificatePath: `/cert-${renewals + 1}` }, issuedAt: now, until: now + 30 * 60_000 };
    },
  });

  assert.equal((await renewing.resolve()).certificatePath, "/cert-1");
  assert.equal(renewals, 0);
  now += 20 * 60_000;
  assert.equal((await renewing.resolve()).certificatePath, "/cert-2");
  assert.equal(renewals, 1);
  assert.equal((await renewing.resolve()).certificatePath, "/cert-2");
  assert.equal(renewals, 1);
});

test("generateKeyPair supports RSA 3072 while defaulting to ed25519", async () => {
  const rsa = await generateKeyPair("ssh-keygen", "ssh-rsa");
  assert.match(rsa.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
  assert.match(rsa.publicKey, /^ssh-rsa \S+ bb-box$/);
  const dir = tempDir("ssh-rsa-check");
  const pubPath = join(dir, "id.pub");
  writeFileSync(pubPath, `${rsa.publicKey}\n`);
  const fingerprint = execFileSync("ssh-keygen", ["-lf", pubPath], { encoding: "utf8" });
  assert.match(fingerprint, /^3072 .*\(RSA\)/);
});

test("publicKeyOnly and connectTimeoutSeconds propagate to both hops without setting KexAlgorithms", async () => {
  const keys = new KeyFile();
  const certPath = await keys.certificate("ssh-rsa-cert-v01@openssh.com AAAA");
  const knownHostsPath = await keys.knownHosts([
    ...knownHostsEntries({ host: "192.0.2.5", port: 22, hostKeys: ["ssh-rsa AAAA"] }),
    ...knownHostsEntries({ host: "bastion.example.com", port: 2222, hostKeys: ["ssh-rsa BBBB"] }),
  ]);

  const options = new Ssh({ keyPath: "/k", binary: "ssh" }).options({
    host: "192.0.2.5",
    port: 22,
    user: "box",
    hostKeys: ["192.0.2.5 ssh-rsa AAAA"],
    knownHostsPath,
    certificatePath: certPath,
    publicKeyOnly: true,
    connectTimeoutSeconds: 15,
    jump: {
      host: "bastion.example.com",
      port: 2222,
      user: "jump",
      hostKeys: ["[bastion.example.com]:2222 ssh-rsa BBBB"],
      knownHostsPath,
    },
  });

  assert.ok(options.includes("IdentitiesOnly=yes"));
  assert.ok(options.includes("IdentityAgent=none"));
  assert.ok(options.includes("PreferredAuthentications=publickey"));
  assert.ok(options.includes(`CertificateFile=${certPath}`));
  assert.ok(options.includes("ConnectTimeout=15"));
  assert.equal(options.some((arg) => arg.startsWith("KexAlgorithms=")), false);
  const proxy = options.find((arg) => arg.startsWith("ProxyCommand="))!;
  assert.ok(proxy.includes("IdentitiesOnly=yes"));
  assert.ok(proxy.includes("IdentityAgent=none"));
  assert.ok(proxy.includes("PreferredAuthentications=publickey"));
  assert.ok(proxy.includes(`CertificateFile=${certPath}`));
  assert.ok(proxy.includes("ConnectTimeout=15"));
  assert.equal(proxy.includes("KexAlgorithms="), false);
  await keys.dispose();
});

test("login back-off waits 60 s after a refused login, doubles up to 15 minutes, and resets on certificate renewal", async () => {
  const dir = tempDir("ssh-login-backoff");
  const countPath = join(dir, "dials");
  const modePath = join(dir, "mode");
  writeFileSync(countPath, "");
  writeFileSync(modePath, "refuse");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(countPath)}, "dial\\n");
const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();
if (mode === "refuse") {
  process.stderr.write("box@192.0.2.40: Permission denied (publickey).\\n");
  process.exit(255);
}
const script = process.argv.at(-1);
const { spawnSync } = require("node:child_process");
const run = spawnSync("/bin/sh", ["-c", script], { stdio: "inherit" });
process.exit(run.status ?? 0);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');

  let now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({ keyPath: "/k", binary, loginBackoff: backoff });
  const target = at("192.0.2.40");
  const other = at("192.0.2.41");
  const transport = new SshTransport(ssh, target, "linux");
  const dials = () => readFileSync(countPath, "utf8").split("\n").filter(Boolean).length;

  await assert.rejects(transport.run("echo hi"), (error: unknown) => error instanceof TransportError && error.code === "unreachable");
  assert.equal(dials(), 1);

  now += 59_000;
  await assert.rejects(transport.run("echo hi"), /Login to 192\.0\.2\.40 was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
  assert.equal(dials(), 1);
  assert.equal(await ssh.probe(target), false);
  assert.equal(dials(), 1);

  assert.equal(backoff.check(other), null);

  now += 1_000;
  await assert.rejects(transport.run("echo hi"), (error: unknown) => error instanceof TransportError);
  assert.equal(dials(), 2);
  assert.equal(backoff.check(target)?.remainingMs, LOGIN_BACKOFF_INITIAL_MS * 2);

  for (const expected of [240_000, 480_000, LOGIN_BACKOFF_MAX_MS, LOGIN_BACKOFF_MAX_MS]) {
    now += backoff.check(target)!.remainingMs;
    await assert.rejects(transport.run("echo hi"), (error: unknown) => error instanceof TransportError);
    assert.equal(backoff.check(target)?.remainingMs, expected);
  }
  const dialsBeforeReset = dials();
  assert.equal(dialsBeforeReset, 6);

  writeFileSync(modePath, "allow");
  backoff.reset(target);
  const ok = await transport.run("echo renewed");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, "renewed\n");
  assert.equal(dials(), dialsBeforeReset + 1);
});

test("refused login on commandRoute and spawn starts the 60-second login back-off", async () => {
  const dir = tempDir("ssh-route-backoff");
  const countPath = join(dir, "dials");
  writeFileSync(countPath, "");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(countPath)}, "dial\\n");
process.stderr.write("box@192.0.2.45: Permission denied (publickey).\\n");
process.exit(255);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');

  let now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({ keyPath: "/k", binary, loginBackoff: backoff });
  const target = at("192.0.2.45");
  const dials = () => readFileSync(countPath, "utf8").split("\n").filter(Boolean).length;

  const channel = await openRoute(ssh.commandRoute(target, "stream-video"));
  const reader = channel.readable.getReader();
  await assert.rejects(reader.read(), /exited with 255/);
  assert.equal(dials(), 1);

  now += 30_000;
  assert.throws(() => ssh.commandRoute(target, "stream-video"), /was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
  await assert.rejects(ssh.spawn(target, "cua-driver"), /was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
  assert.throws(() => ssh.route(target, 5900), /was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
  assert.equal(dials(), 1);
});

test("refused login on route starts the 60-second login back-off", async () => {
  const dir = tempDir("ssh-port-route-backoff");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
process.stderr.write("box@192.0.2.47: Permission denied (publickey).\\n");
process.exit(255);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({ keyPath: "/k", binary, loginBackoff: backoff });
  const target = at("192.0.2.47");
  const channel = await openRoute(ssh.route(target, 5900));
  const reader = channel.readable.getReader();
  await assert.rejects(reader.read(), /exited with 255/);
  assert.throws(() => ssh.route(target, 5900), /was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
});

test("a command exiting 255 with permission denied in stderr does not start login back-off", async () => {
  const dir = tempDir("ssh-cmd-255-no-backoff");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
process.stderr.write("cat: /etc/secret: permission denied\\n");
process.exit(255);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({ keyPath: "/k", binary, loginBackoff: backoff });
  const target = at("192.0.2.48");
  const result = await ssh.run(target, "cat /etc/secret");
  assert.equal(result.exitCode, 255);
  assert.equal(backoff.check(target), null);
});

test("IPv6 login refusals start the 60-second login back-off", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const v6 = at("2001:db8::10");
  const v6Bracketed = at("2001:db8::11");
  const ssh = new Ssh({ keyPath: "/k", loginBackoff: backoff });
  assert.equal(ssh.isLoginBackedOff(v6), false);

  const dir = tempDir("ssh-ipv6-backoff");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const target = process.argv.find((arg) => arg.startsWith("box@"));
process.stderr.write(target.includes("::11") ? "box@[2001:db8::11]: Permission denied (publickey).\\n" : "box@2001:db8::10: Permission denied (publickey).\\n");
process.exit(255);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const v6Ssh = new Ssh({ keyPath: "/k", binary, loginBackoff: backoff });
  return Promise.all([
    v6Ssh.run(v6, "true").then(() => {
      assert.equal(v6Ssh.isLoginBackedOff(v6), true);
    }),
    v6Ssh.run(v6Bracketed, "true").then(() => {
      assert.equal(v6Ssh.isLoginBackedOff(v6Bracketed), true);
    }),
  ]).then(() => undefined);
});

test("ssh.retire stops new commands from reusing an old master without killing active sessions", async () => {
  const { ssh, log } = fakeSsh({ share: true });
  const target = at("192.0.2.46");
  const first = await ssh.run(target, "echo first");
  assert.equal(first.stdout, "first\n");
  const closesBefore = log().filter((entry) => entry.control === "exit").length;

  ssh.retire(target);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const closesAfterRetire = log().filter((entry) => entry.control === "exit").length;
  assert.equal(closesAfterRetire, closesBefore);

  const second = await ssh.run(target, "echo second");
  assert.equal(second.stdout, "second\n");
  assert.equal(log().filter((entry) => entry.control === "master").length, 2);
  await ssh.dispose();
});

test("IPv6 destination behind a jump host brackets %h in ProxyCommand", () => {
  const ssh = new Ssh({ keyPath: "/k" });
  const key = "192.0.2.5 ssh-ed25519 AAAA";
  const proxyOf = (host: string) => {
    const opts = ssh.options({
      host,
      port: 22,
      user: "box",
      hostKeys: [key],
      knownHostsPath: "/tmp/known_hosts",
      jump: { host: "jump.example.com", port: 22, user: "box", hostKeys: [key], knownHostsPath: "/tmp/known_hosts" },
    });
    return opts.find((opt) => opt.startsWith("ProxyCommand=")) ?? "";
  };
  const v6 = proxyOf("2001:db8::10");
  assert.match(v6, / '-W' \[%h\]:%p /);
  assert.doesNotMatch(v6, / '-W' %h:%p /);
  assert.match(proxyOf("[2001:db8::10]"), / '-W' %h:%p /);
  assert.match(proxyOf("192.0.2.10"), / '-W' %h:%p /);
});

test("account-stage login refusal with empty stderr starts 60-second back-off and opens one connection", async () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const shareDir = tempDir("ssh-acct-share");
  const dir = tempDir("ssh-acct-refusal");
  const logFile = join(dir, "calls.log");
  const binary = join(dir, "ssh");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, process.argv.slice(2).join(" ") + "\\n");
process.exit(255);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const ssh = new Ssh({ keyPath: "/k", binary, shareDir, loginBackoff: backoff, countAnyLoginFailure: true });
  const target = {
    ...at("192.0.2.20"),
    backoffKey: "alloc-1",
    jump: at("jump.example.com"),
  };
  const err = await ssh.run(target, "true").catch((thrown: unknown) => thrown);
  assert.ok(err instanceof Error);
  assert.match(err.message, /Login to jump\.example\.com was refused at 2030-01-01 00:00:00 UTC\. BB Box makes no login to it before 2030-01-01 00:01:00 UTC\./);
  assert.equal(ssh.isLoginBackedOff(target), true);
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1);
  await ssh.dispose();
});

test("per-box login back-off isolates boxes behind the same jump host", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const jump = at("jump.example.com");
  const boxA = { ...at("192.0.2.21"), backoffKey: "vm-a:req-a", jump };
  const boxB = { ...at("192.0.2.22"), backoffKey: "vm-b:req-b", jump };
  backoff.recordRefusal(boxA, "");
  assert.equal(backoff.check(boxA)?.host, "jump.example.com");
  assert.equal(backoff.check(boxB), null);
});

test("direct-path command exiting 255 with an OpenSSH refusal line in stderr does not start login back-off", async () => {
  const { ssh: fake } = fakeSsh({ share: false });
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({ keyPath: "/k", binary: fake.binary, loginBackoff: backoff, countAnyLoginFailure: true });
  const target = at("192.0.2.49");
  const cmd = 'printf "git@example.com: Permission denied (publickey).\\n" >&2; exit 255';
  const result = await ssh.run(target, cmd);
  assert.equal(result.exitCode, 255);
  assert.equal(backoff.check(target), null);

  let streamedStderr = "";
  const streamed = await ssh.stream(target, cmd, {
    onOutput: (chunk, from) => {
      if (from === "stderr") streamedStderr += Buffer.from(chunk).toString("utf8");
    },
  });
  assert.equal(streamed.exitCode, 255);
  assert.match(streamedStderr, /Permission denied \(publickey\)/);
  assert.equal(backoff.check(target), null);
});

function extractEndMark(script: string): string {
  const match = [...script.matchAll(/printf '%s%s%s\\n' '([^']*)' '([^']*)'/g)][0];
  assert.ok(match, "expected end mark in script");
  return `${match[1]}${match[2]}`;
}

function scriptedSsh(dir: string, body: string): {
  readonly binary: string;
  readonly log: () => { target: string; command: string; args: string[]; control?: string }[];
} {
  const logFile = join(dir, "log.jsonl");
  const binary = join(dir, "ssh");
  writeFileSync(logFile, "");
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const control = args.includes("-O") ? args[args.indexOf("-O") + 1] : args.includes("-N") ? "master" : null;
const split = control ? args.length : args.indexOf("--");
const target = args[split - 1];
const command = control ? "" : args.slice(split + 1).join(" ");
const entry = { target, command, args: args.slice(0, split - 1), ...(control ? { control } : {}) };
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + "\\n");
const socketArg = args.find((arg) => arg.startsWith("ControlPath="));
const socket = socketArg ? socketArg.slice("ControlPath=".length) : null;
if (control === "exit") {
  if (socket) fs.rmSync(socket, { force: true });
  process.exit(0);
}
if (control === "master") {
  if (socket) fs.writeFileSync(socket, "");
  process.exit(0);
}
const markMatches = [...command.matchAll(/printf '%s%s%s\\\\n' '([^']*)' '([^']*)'/g)];
const mark = markMatches.length ? markMatches[0][1] + markMatches[0][2] : "";
${body}
`,
    { mode: 0o755 },
  );
  return {
    binary,
    log: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { target: string; command: string; args: string[]; control?: string }),
  };
}

test("a file read that hits its limit reports timed out with the byte count even when stderr's mark arrived", async () => {
  const stalledAfterStderrMark = (script: string): [string, ...string[]] => {
    const mark = extractEndMark(script);
    return ["sh", "-c", `printf 'fourteen bytes'; printf '%s0\\n' ${quote(mark)} >&2; while :; do sleep 60; done`];
  };
  const line = new CommandLine({ argv: stalledAfterStderrMark });

  const startedOverall = Date.now();
  await assert.rejects(
    line.readFile("/tmp/file", { maxBytes: 1024, timeoutMs: 120, firstByteMs: 5_000, stallMs: 5_000, afterStderrMarkMs: 5_000 }),
    (error: unknown) =>
      error instanceof Error &&
      /^Could not read \/tmp\/file: timed out \(14 bytes arrived\)\.$/.test(error.message) &&
      !/connection ended/i.test(error.message),
  );
  assert.ok(Date.now() - startedOverall < 4_000);

  const startedGrace = Date.now();
  await assert.rejects(
    line.readFile("/tmp/file", { maxBytes: 1024, timeoutMs: 10_000, firstByteMs: 5_000, stallMs: 5_000, afterStderrMarkMs: 80 }),
    /^CommandError: Could not read \/tmp\/file: timed out \(14 bytes arrived\)\.$/,
  );
  assert.ok(Date.now() - startedGrace < 4_000);
});

test("a file read ends as soon as stdout's mark arrives without waiting for stderr's, while run and stream still wait", async () => {
  const missingStderrMark = (script: string): [string, ...string[]] => {
    const mark = extractEndMark(script);
    return ["sh", "-c", `printf 'whole-file'; printf '%s0\\n' ${quote(mark)}; while :; do sleep 60; done`];
  };
  const line = new CommandLine({ argv: missingStderrMark });

  const started = Date.now();
  const data = await line.readFile("/tmp/file", { maxBytes: 1024, timeoutMs: 10_000, firstByteMs: 5_000, stallMs: 5_000, afterStderrMarkMs: 5_000 });
  assert.equal(data.toString("utf8"), "whole-file");
  assert.ok(Date.now() - started < 4_000);

  const runResult = await line.run("true", { timeoutMs: 120 });
  assert.equal(runResult.timedOut, true);

  const streamedResult = await line.stream("true", { timeoutMs: 120, onOutput: () => undefined });
  assert.equal(streamedResult.timedOut, true);
});

test("a file read notices output that stops part way and tolerates a slow first byte", async () => {
  const stopsPartWay = (): [string, ...string[]] => ["sh", "-c", "printf 'partial'; while :; do sleep 60; done"];
  const stalling = new CommandLine({ argv: stopsPartWay });
  const started = Date.now();
  await assert.rejects(
    stalling.readFile("/tmp/part", { maxBytes: 1024, timeoutMs: 10_000, firstByteMs: 5_000, stallMs: 80, afterStderrMarkMs: 80 }),
    /^CommandError: Could not read \/tmp\/part: timed out \(7 bytes arrived\)\.$/,
  );
  assert.ok(Date.now() - started < 4_000);

  const slowFirstByte = (script: string): [string, ...string[]] => {
    const mark = extractEndMark(script);
    return ["sh", "-c", `sleep 0.16; printf 'ready'; printf '%s0\\n' ${quote(mark)}`];
  };
  const patientStart = new CommandLine({ argv: slowFirstByte });
  const bytes = await patientStart.readFile("/tmp/slow-start", { maxBytes: 1024, timeoutMs: 10_000, firstByteMs: 5_000, stallMs: 60, afterStderrMarkMs: 60 });
  assert.equal(bytes.toString("utf8"), "ready");
});

test("slow output that keeps moving past the stall limit finishes whole on one try", async () => {
  const trickle = (script: string): [string, ...string[]] => {
    const mark = extractEndMark(script);
    return [
      "sh",
      "-c",
      `for p in a1 b2 c3 d4 e5 f6 g7 h8 i9 j0 k1 l2; do printf '%s' "$p"; sleep 0.05; done; printf '%s0\\n' ${quote(mark)}`,
    ];
  };
  const line = new CommandLine({ argv: trickle });
  const data = await line.readFile("/tmp/slow", { maxBytes: 1024, timeoutMs: 10_000, firstByteMs: 400, stallMs: 220, afterStderrMarkMs: 100 });
  assert.equal(data.toString("utf8"), "a1b2c3d4e5f6g7h8i9j0k1l2");

  const dir = tempDir("ssh-slow-moving");
  const shareDir = join(dir, "shared");
  mkdirSync(shareDir);
  const { binary, log } = scriptedSsh(
    dir,
    `const chunks = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
let i = 0;
const tick = () => {
  if (i < chunks.length) {
    process.stdout.write(chunks[i++]);
    setTimeout(tick, 50);
    return;
  }
  process.stdout.write(mark + "0\\n");
  process.stderr.write(mark + "0\\n");
};
tick();`,
  );
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    shareDir,
    readLimits: { firstByteMs: 5_000, stallMs: 220, afterStderrMarkMs: 100, finalFirstByteMs: 5_000, finalStallMs: 500, finalAfterStderrMarkMs: 500, retryDelayMs: 0 },
  });
  const read = await ssh.readFile(at("192.0.2.60"), "slow.bin", { maxBytes: 1024 });
  assert.equal(read.toString("utf8"), "p1p2p3p4p5p6p7p8");
  assert.equal(log().filter((entry) => !entry.control).length, 1);
  await ssh.dispose();
});

test("a stalled or incomplete read retires the shared connection without killing running commands and retries on a new connection", async () => {
  const dir = tempDir("ssh-read-retry");
  const shareDir = join(dir, "shared");
  const countFile = join(dir, "reads");
  mkdirSync(shareDir);
  writeFileSync(countFile, "0");
  const { binary, log } = scriptedSsh(
    dir,
    `if (command.includes("concurrent-job")) {
  setTimeout(() => {
    process.stdout.write("still-running\\n" + mark + "0\\n");
    process.stderr.write(mark + "0\\n");
  }, 250);
  return;
}
if (command.includes("cat --")) {
  const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
  if (n === 1) {
    process.stdout.write("stale-partial-bytes");
    process.stderr.write(mark + "0\\n");
    setInterval(() => {}, 1000);
    return;
  }
  if (n === 3) {
    process.stdout.write("truncated-bytes");
    process.stderr.write(mark + "0\\n");
    process.exit(0);
  }
  process.stdout.write("whole-fresh-file-" + n + mark + "0\\n");
  process.stderr.write(mark + "0\\n");
  return;
}
process.stdout.write("ok\\n" + mark + "0\\n");
process.stderr.write(mark + "0\\n");`,
  );
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    shareDir,
    readLimits: { firstByteMs: 5_000, stallMs: 500, afterStderrMarkMs: 80, finalFirstByteMs: 5_000, finalStallMs: 1_000, finalAfterStderrMarkMs: 1_000, retryDelayMs: 0 },
  });
  const target = at("192.0.2.61");
  await ssh.run(target, "echo warm");
  const [firstSocket] = sockets(log(), "box@192.0.2.61");
  assert.ok(firstSocket);

  const concurrent = ssh.run(target, "echo concurrent-job");
  const firstRead = await ssh.readFile(target, "data.bin", { maxBytes: 1024 });
  assert.equal(firstRead.toString("utf8"), "whole-fresh-file-2");
  assert.equal((await concurrent).stdout, "still-running\n");
  assert.equal(log().filter((entry) => entry.control === "exit").length, 0);

  await ssh.run(target, "echo after-stall");
  const entriesAfterStall = log();
  const readEntries = entriesAfterStall.filter((entry) => !entry.control && entry.command.includes("cat --"));
  assert.equal(readEntries.length, 2);
  assert.equal(readEntries[0]!.args.includes(`ControlPath=${firstSocket}`), true);
  assert.equal(readEntries[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);

  const [s1, s2] = sockets(entriesAfterStall, "box@192.0.2.61");
  assert.ok(s2 && s2 !== s1);
  const afterStallCmd = entriesAfterStall.filter((entry) => !entry.control && entry.command.includes("after-stall")).at(-1)!;
  assert.equal(afterStallCmd.args.includes(`ControlPath=${s2}`), true);
  assert.equal(afterStallCmd.args.includes(`ControlPath=${s1}`), false);

  const secondRead = await ssh.readFile(target, "data.bin", { maxBytes: 1024 });
  assert.equal(secondRead.toString("utf8"), "whole-fresh-file-4");
  await ssh.run(target, "echo after-incomplete");
  const entriesAfterIncomplete = log();
  const incompleteReads = entriesAfterIncomplete.filter((entry) => !entry.control && entry.command.includes("cat --")).slice(2);
  assert.equal(incompleteReads.length, 2);
  assert.equal(incompleteReads[0]!.args.includes(`ControlPath=${s2}`), true);
  assert.equal(incompleteReads[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  const [, , s3] = sockets(entriesAfterIncomplete, "box@192.0.2.61");
  assert.ok(s3 && s3 !== s2);
  await ssh.dispose();
});

test("a slow output with pauses past try 1's silence limit finishes on try 2, a pause after stderr's mark finishes on try 3, and all-stalling retries report timed out with the byte count", async () => {
  const dir = tempDir("ssh-read-all-stall");
  const shareDir = join(dir, "shared");
  const countFile = join(dir, "reads");
  const modeFile = join(dir, "mode");
  mkdirSync(shareDir);
  writeFileSync(countFile, "0");
  writeFileSync(modeFile, "try2-silence");
  const { binary, log } = scriptedSsh(
    dir,
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
if (mode === "try2-silence") {
  process.stdout.write("part");
  setTimeout(() => {
    process.stdout.write("-try2" + mark + "0\\n");
    process.stderr.write(mark + "0\\n");
  }, 200);
  return;
}
if (mode === "try3-stderr") {
  process.stdout.write("part");
  process.stderr.write(mark + "0\\n");
  setTimeout(() => {
    process.stdout.write("-try3" + mark + "0\\n");
  }, 200);
  return;
}
process.stdout.write(n === 3 ? "seventeen bytes!!" : "short");
process.stderr.write(mark + "0\\n");
setInterval(() => {}, 1000);`,
  );
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    shareDir,
    readLimits: { firstByteMs: 5_000, stallMs: 80, afterStderrMarkMs: 60, finalFirstByteMs: 5_000, finalStallMs: 1_000, finalAfterStderrMarkMs: 1_000, retryDelayMs: 0 },
  });
  const target = at("192.0.2.62");

  const onTry2 = await ssh.readFile(target, "data.bin", { maxBytes: 1024 });
  assert.equal(onTry2.toString("utf8"), "part-try2");
  const try2Batch = log().filter((entry) => !entry.control);
  assert.equal(try2Batch.length, 2);
  assert.equal(try2Batch[0]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  assert.equal(try2Batch[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);

  writeFileSync(countFile, "0");
  writeFileSync(modeFile, "try3-stderr");
  const onTry3 = await ssh.readFile(target, "data.bin", { maxBytes: 1024 });
  assert.equal(onTry3.toString("utf8"), "part-try3");
  const try3Batch = log().filter((entry) => !entry.control).slice(2);
  assert.equal(try3Batch.length, 3);
  assert.equal(try3Batch[0]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  assert.equal(try3Batch[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  assert.equal(try3Batch[2]!.args.some((arg) => arg.startsWith("ControlPath=")), false);

  writeFileSync(countFile, "0");
  writeFileSync(modeFile, "all-stall");
  const fastFailSsh = new Ssh({
    keyPath: "/k",
    binary,
    shareDir,
    readLimits: { firstByteMs: 5_000, stallMs: 5_000, afterStderrMarkMs: 60, finalFirstByteMs: 5_000, finalStallMs: 5_000, finalAfterStderrMarkMs: 100, retryDelayMs: 0 },
  });
  const startedAllStall = Date.now();
  await assert.rejects(
    fastFailSsh.readFile(target, "data.bin", { maxBytes: 1024 }),
    (error: unknown) =>
      error instanceof SshError &&
      /^Could not read data\.bin: timed out \(17 bytes arrived\)\.$/.test(error.message) &&
      !/connection ended/i.test(error.message) &&
      !/Try again/.test(error.message),
  );
  assert.ok(Date.now() - startedAllStall < 4_000);
  const allStallBatch = log().filter((entry) => !entry.control).slice(5);
  assert.equal(allStallBatch.length, 3);
  assert.equal(allStallBatch[0]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  assert.equal(allStallBatch[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  assert.equal(allStallBatch[2]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  await ssh.dispose();
  await fastFailSsh.dispose();
});

test("all read tries share one time budget, the default stays 120 s, and a caller timeoutMs wins", async () => {
  assert.equal(READ_TIMEOUT_MS, 120_000);
  const dir = tempDir("ssh-read-budget");
  const { binary, log } = scriptedSsh(
    dir,
    `if (!command.includes("cat --")) {
  process.stdout.write(mark + "0\\n");
  process.stderr.write(mark + "0\\n");
  process.exit(0);
}
process.stdout.write("part");
setInterval(() => {}, 1000);`,
  );
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    readLimits: { timeoutMs: 260, firstByteMs: 5_000, stallMs: 100, afterStderrMarkMs: 100, finalFirstByteMs: 5_000, finalStallMs: 5_000, finalAfterStderrMarkMs: 5_000, retryDelayMs: 0 },
  });
  const started = Date.now();
  await assert.rejects(
    ssh.readFile(at("192.0.2.66"), "budget.bin", { maxBytes: 1024 }),
    /^SshError: Could not read budget\.bin: timed out \(4 bytes arrived\)\.$/,
  );
  assert.ok(Date.now() - started < 2_000);
  assert.equal(log().filter((entry) => !entry.control).length, 2);

  const callerSsh = new Ssh({
    keyPath: "/k",
    binary,
    readLimits: { timeoutMs: 10_000, firstByteMs: 5_000, stallMs: 100, afterStderrMarkMs: 100, finalFirstByteMs: 5_000, finalStallMs: 5_000, finalAfterStderrMarkMs: 5_000, retryDelayMs: 0 },
  });
  const callerStarted = Date.now();
  await assert.rejects(
    new SshTransport(callerSsh, at("192.0.2.66"), "linux").readFile("caller.bin", { maxBytes: 1024, timeoutMs: 260 }),
    /^SshError: Could not read caller\.bin: timed out \(4 bytes arrived\)\.$/,
  );
  assert.ok(Date.now() - callerStarted < 2_000);
  assert.equal(log().filter((entry) => !entry.control && entry.command.includes("cat --")).length, 4);
});

test("after the short silence age on try 1 a pause past the short limit does not end try 1, while stderr's mark still cuts it short", async () => {
  const dir = tempDir("ssh-read-age");
  const shareDir = join(dir, "shared");
  const modeFile = join(dir, "mode");
  const countFile = join(dir, "count");
  mkdirSync(shareDir);
  writeFileSync(modeFile, "pause-after-age");
  writeFileSync(countFile, "0");
  const { binary, log } = scriptedSsh(
    dir,
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
if (mode === "stderr-after-age" && n === 2) {
  process.stdout.write("fresh" + mark + "0\\n");
  process.stderr.write(mark + "0\\n");
  return;
}
process.stdout.write("a");
setTimeout(() => process.stdout.write("b"), 45);
setTimeout(() => process.stdout.write("c"), 90);
setTimeout(() => {
  process.stdout.write("d");
  if (mode === "stderr-after-age") {
    process.stderr.write(mark + "0\\n");
    setInterval(() => {}, 1000);
    return;
  }
  setTimeout(() => {
    process.stdout.write("-end" + mark + "0\\n");
    process.stderr.write(mark + "0\\n");
  }, 200);
}, 145);`,
  );
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    shareDir,
    readLimits: {
      firstByteMs: 5_000,
      stallMs: 80,
      shortStallAgeMs: 120,
      afterStderrMarkMs: 60,
      finalFirstByteMs: 5_000,
      finalStallMs: 1_000,
      finalAfterStderrMarkMs: 1_000,
      retryDelayMs: 0,
    },
  });
  const target = at("192.0.2.68");

  const aged = await ssh.readFile(target, "slow-late.bin", { maxBytes: 1024 });
  assert.equal(aged.toString("utf8"), "abcd-end");
  assert.equal(log().filter((entry) => !entry.control).length, 1);

  writeFileSync(countFile, "0");
  writeFileSync(modeFile, "stderr-after-age");
  const startedStderr = Date.now();
  const retried = await ssh.readFile(target, "late-stderr.bin", { maxBytes: 1024 });
  assert.equal(retried.toString("utf8"), "fresh");
  assert.ok(Date.now() - startedStderr < 900);
  const secondBatch = log().filter((entry) => !entry.control).slice(1);
  assert.equal(secondBatch.length, 2);
  assert.equal(secondBatch[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  await ssh.dispose();
});

test("boxFileSum accepts a parsed sum on exit 0 even when timedOut is set, reports timed out when no sum parsed, and passes its optional limit", async () => {
  assert.equal(BOX_FILE_SUM_TIMEOUT_MS, 10 * 60_000);
  const seenTimeouts: (number | undefined)[] = [];
  const validHash = "a".repeat(64);
  let nextResult = { exitCode: 0, stdout: "", stderr: "", timedOut: true, truncated: false, durationMs: 30_000 };
  const transport = {
    run: async (_script: string, options?: { timeoutMs?: number }) => {
      seenTimeouts.push(options?.timeoutMs);
      return nextResult;
    },
  } as unknown as CommandTransport;

  await assert.rejects(boxFileSum(transport, "linux", "big.bin", undefined, 30_000), /^Error: Box could not read big\.bin: timed out\.$/);
  assert.equal(seenTimeouts[0], 30_000);

  nextResult = { exitCode: 0, stdout: `${validHash} 10`, stderr: "", timedOut: true, truncated: false, durationMs: 30_000 };
  assert.deepEqual(await boxFileSum(transport, "linux", "big.bin"), { sha256: validHash, bytes: 10 });
  assert.equal(seenTimeouts[1], BOX_FILE_SUM_TIMEOUT_MS);
});

test("countAnyLoginFailure counts a direct exit 255 only when no bytes or mark arrived, and leaves writeFile unchanged", async () => {
  const dir = tempDir("ssh-read-count-login");
  const modeFile = join(dir, "mode");
  const countFile = join(dir, "count");
  writeFileSync(modeFile, "drop-once");
  writeFileSync(countFile, "0");
  const { binary, log } = scriptedSsh(
    dir,
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
if (mode === "drop-once") {
  if (n === 1) {
    process.stdout.write("partial");
    process.exit(255);
  }
  process.stdout.write("recovered" + mark + "0\\n");
  process.stderr.write(mark + "0\\n");
  process.exit(0);
}
if (mode === "drop-always") {
  process.stdout.write("partial");
  process.exit(255);
}
process.exit(255);`,
  );
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    loginBackoff: backoff,
    countAnyLoginFailure: true,
    readLimits: { firstByteMs: 5_000, stallMs: 500, afterStderrMarkMs: 500, finalFirstByteMs: 5_000, finalStallMs: 500, finalAfterStderrMarkMs: 500, retryDelayMs: 0 },
  });
  const target = at("192.0.2.67");
  const dials = () => log().filter((entry) => !entry.control).length;

  const recovered = await ssh.readFile(target, "data.bin", { maxBytes: 1024 });
  assert.equal(recovered.toString("utf8"), "recovered");
  assert.equal(dials(), 2);
  assert.equal(ssh.isLoginBackedOff(target), false);

  writeFileSync(modeFile, "drop-always");
  await assert.rejects(ssh.readFile(target, "data.bin", { maxBytes: 1024 }), /exit 255/);
  assert.equal(dials(), 5);
  assert.equal(ssh.isLoginBackedOff(target), false);

  writeFileSync(modeFile, "empty-255");
  await assert.rejects(ssh.writeFile(target, "out.bin", new TextEncoder().encode("hi")), /exit 255/);
  assert.equal(dials(), 6);
  assert.equal(ssh.isLoginBackedOff(target), false);

  await assert.rejects(ssh.readFile(target, "data.bin", { maxBytes: 1024 }), /exit 255/);
  assert.equal(dials(), 7);
  assert.equal(ssh.isLoginBackedOff(target), true);
});

test("an aborted read stops at once during a try and between tries", async () => {
  const dir = tempDir("ssh-read-abort");
  const startedFile = join(dir, "started");
  const modeFile = join(dir, "mode");
  const doneFile = join(dir, "done");
  writeFileSync(startedFile, "");
  writeFileSync(modeFile, "stall");
  const { binary, log } = scriptedSsh(
    dir,
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
fs.appendFileSync(${JSON.stringify(startedFile)}, "1\\n");
if (mode === "incomplete") {
  process.stdout.write("part");
  process.stderr.write(mark + "0\\n");
  fs.writeFileSync(${JSON.stringify(doneFile)}, "done");
  process.exit(0);
}
process.stdout.write("part");
setInterval(() => {}, 1000);`,
  );

  const duringSsh = new Ssh({
    keyPath: "/k",
    binary,
    readLimits: { firstByteMs: 5_000, stallMs: 5_000, afterStderrMarkMs: 5_000, finalFirstByteMs: 5_000, finalStallMs: 5_000, finalAfterStderrMarkMs: 5_000, retryDelayMs: 0 },
  });
  const during = new AbortController();
  const duringPromise = duringSsh.readFile(at("192.0.2.63"), "data.bin", { maxBytes: 1024, signal: during.signal });
  for (let i = 0; i < 500 && !readFileSync(startedFile, "utf8").trim(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const duringAbortAt = Date.now();
  during.abort(new Error("cancelled during try"));
  await assert.rejects(duringPromise, /cancelled during try/);
  assert.ok(Date.now() - duringAbortAt < 2_000);
  assert.equal(log().filter((entry) => !entry.control).length, 1);

  writeFileSync(modeFile, "incomplete");
  const betweenSsh = new Ssh({
    keyPath: "/k",
    binary,
    readLimits: { firstByteMs: 5_000, stallMs: 5_000, afterStderrMarkMs: 5_000, finalFirstByteMs: 5_000, finalStallMs: 5_000, finalAfterStderrMarkMs: 5_000, retryDelayMs: 5_000 },
  });
  const between = new AbortController();
  const betweenPromise = betweenSsh.readFile(at("192.0.2.63"), "data.bin", { maxBytes: 1024, signal: between.signal });
  for (let i = 0; i < 500 && !existsSync(doneFile); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const betweenAbortAt = Date.now();
  between.abort(new Error("cancelled between tries"));
  await assert.rejects(betweenPromise, /cancelled between tries/);
  assert.ok(Date.now() - betweenAbortAt < 2_000);
  assert.equal(log().filter((entry) => !entry.control).length, 2);
});

test("a read that fails for a real reason is tried once", async () => {
  const dir = tempDir("ssh-read-real-failure");
  const modeFile = join(dir, "mode");
  writeFileSync(modeFile, "missing");
  const { binary, log } = scriptedSsh(
    dir,
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode === "missing") {
  process.stderr.write("cat: missing.txt: No such file or directory\\n" + mark + "1\\n");
  process.stdout.write(mark + "1\\n");
  process.exit(1);
}
if (mode === "large") {
  process.stdout.write("0123456789" + mark + "0\\n");
  process.stderr.write(mark + "0\\n");
  process.exit(0);
}
if (mode === "refused") {
  process.stderr.write("box@192.0.2.64: Permission denied (publickey).\\n");
  process.exit(255);
}`,
  );
  const now = Date.parse("2030-01-01T00:00:00Z");
  const backoff = new LoginBackoff(() => now);
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    loginBackoff: backoff,
    readLimits: { firstByteMs: 5_000, stallMs: 500, afterStderrMarkMs: 500, finalFirstByteMs: 5_000, finalStallMs: 500, finalAfterStderrMarkMs: 500, retryDelayMs: 0 },
  });
  const target = at("192.0.2.64");
  const dials = () => log().filter((entry) => !entry.control).length;

  await assert.rejects(ssh.readFile(target, "missing.txt", { maxBytes: 1024 }), /Could not read missing\.txt: exit 1 \(cat: missing\.txt: No such file or directory\)\./);
  assert.equal(dials(), 1);

  writeFileSync(modeFile, "large");
  await assert.rejects(ssh.readFile(target, "big.bin", { maxBytes: 4 }), /big\.bin is larger than 4 bytes\./);
  assert.equal(dials(), 2);

  writeFileSync(modeFile, "refused");
  await assert.rejects(ssh.readFile(target, "secret.bin", { maxBytes: 1024 }), /exit 255/);
  assert.equal(dials(), 3);
  assert.equal(ssh.isLoginBackedOff(target), true);

  await assert.rejects(ssh.readFile(target, "secret.bin", { maxBytes: 1024 }), /Login to 192\.0\.2\.64 was refused at .* UTC\. BB Box makes no login to it before .* UTC\./);
  assert.equal(dials(), 3);
});

test("a Windows read notices a mid-file stall and retries on a new connection", async () => {
  const dir = tempDir("ssh-win-read-retry");
  const shareDir = join(dir, "shared");
  const countFile = join(dir, "reads");
  mkdirSync(shareDir);
  writeFileSync(countFile, "0");
  const payload = "windows-file-bytes";
  const hash = createHash("sha256").update(payload).digest("hex");
  const { binary, log } = scriptedSsh(
    dir,
    `const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
if (n === 1 || n === 3) {
  process.stdout.write("partial-win");
  setInterval(() => {}, 1000);
  return;
}
if (n === 2) {
  process.stdout.write(${JSON.stringify(payload)});
  process.exit(0);
}
process.stdout.write(${JSON.stringify(`${payload}\n${hash} ${payload.length}`)});
process.exit(0);`,
  );
  const ssh = new Ssh({
    keyPath: "/k",
    binary,
    shareDir,
    readLimits: { firstByteMs: 5_000, stallMs: 80, afterStderrMarkMs: 80, finalFirstByteMs: 5_000, finalStallMs: 500, finalAfterStderrMarkMs: 500, retryDelayMs: 0 },
  });
  const target = at("192.0.2.65");
  const plain = await ssh.readFile(target, "win.bin", { maxBytes: 1024 }, "windows");
  assert.equal(plain.toString("utf8"), payload);

  const summed = await ssh.readFileSummed(target, "win.bin", { maxBytes: 1024 }, "windows");
  assert.ok(summed);
  assert.equal(Buffer.from(summed.data).toString("utf8"), payload);
  assert.deepEqual(summed.sum, { sha256: hash, bytes: payload.length });

  const commands = log().filter((entry) => !entry.control);
  assert.equal(commands.length, 4);
  assert.equal(commands[0]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  assert.equal(commands[1]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  assert.equal(commands[2]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  assert.equal(commands[3]!.args.some((arg) => arg.startsWith("ControlPath=")), false);
  await ssh.dispose();
});

function earlyExitDroppingCommand(dir: string, options: { prefixBytes: number; drainMs: number }): string {
  const helper = join(dir, "early-exit-drop.cjs");
  writeFileSync(
    helper,
    `const { spawn } = require("node:child_process");
const script = process.argv[2] || "";
const prefixBytes = ${options.prefixBytes};
const drainMs = ${options.drainMs};
const child = spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "pipe"], detached: true });
let drained = false;
let exited = false;
let sentPrefix = 0;
let held = [];
let stderrChunks = [];
let drainTimer = null;
const stopChild = () => {
  if (child.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
};
process.on("SIGTERM", () => { stopChild(); process.exit(0); });
process.on("SIGINT", () => { stopChild(); process.exit(0); });
process.stdin.on("data", (chunk) => child.stdin.write(chunk));
process.stdin.on("end", () => child.stdin.end());
process.stdin.on("error", () => {});
child.stdin.on("error", () => {});
child.stdout.on("data", (chunk) => {
  if (exited) return;
  if (drained) {
    process.stdout.write(chunk);
    return;
  }
  if (sentPrefix < prefixBytes) {
    const take = Math.min(chunk.length, prefixBytes - sentPrefix);
    process.stdout.write(chunk.subarray(0, take));
    sentPrefix += take;
    if (take < chunk.length) held.push(chunk.subarray(take));
  } else {
    held.push(chunk);
  }
  if (!drainTimer) {
    drainTimer = setTimeout(() => {
      drainTimer = null;
      if (exited) return;
      drained = true;
      for (const part of held) process.stdout.write(part);
      held = [];
      for (const part of stderrChunks) process.stderr.write(part);
      stderrChunks = [];
    }, drainMs);
  }
});
child.stderr.on("data", (chunk) => {
  if (drained || exited) {
    process.stderr.write(chunk);
    return;
  }
  stderrChunks.push(chunk);
});
child.on("exit", (code) => {
  exited = true;
  if (!drained && held.length > 0) {
    if (drainTimer) clearTimeout(drainTimer);
    for (const part of stderrChunks) process.stderr.write(part);
    stderrChunks = [];
    held = [];
    setInterval(() => {}, 60000);
    return;
  }
  for (const part of stderrChunks) process.stderr.write(part);
  process.exit(code ?? 1);
});
`,
    { mode: 0o755 },
  );
  return helper;
}

test("endMarked leaves the command line byte for byte unchanged without a hold, and sleeps before exiting with the script's status when given one", () => {
  const withoutHold = endMarked("echo hi", "bb-box-end-1234:", false);
  assert.equal(
    withoutHold,
    '"${SHELL:-/bin/sh}" -c \'echo hi\' </dev/null; bb_box_status=$?; ' +
      "printf '%s%s%s\\n' 'bb-box-e' 'nd-1234:' \"$bb_box_status\"; " +
      "printf '%s%s%s\\n' 'bb-box-e' 'nd-1234:' \"$bb_box_status\" >&2; exit \"$bb_box_status\"",
  );
  assert.equal(endMarked("echo hi", "bb-box-end-1234:", false, 0), withoutHold);
  assert.equal(
    endMarked("echo hi", "bb-box-end-1234:", false, 2_000),
    withoutHold.replace('; exit "$bb_box_status"', '; sleep 2; exit "$bb_box_status"'),
  );
  assert.equal(
    endMarked("echo hi", "bb-box-end-1234:", false, 250),
    withoutHold.replace('; exit "$bb_box_status"', '; sleep 0.25; exit "$bb_box_status"'),
  );
  const directExit = spawnSync("sh", ["-c", endMarked("exit 17", "bb-box-end-1234:", false, 50)], { encoding: "utf8" });
  assert.equal(directExit.status, 17);
  assert.match(directExit.stdout, /bb-box-end-1234:17/);
  assert.match(directExit.stderr, /bb-box-end-1234:17/);
});

test("a burst read that stalls when the script exits right away arrives whole on try 1 with holdAfterMarksMs, and returns well before the hold ends", async () => {
  const dir = tempDir("hold-after-marks");
  const file = join(dir, "burst.bin");
  const payload = Buffer.alloc(32 * 1024, 0x61);
  writeFileSync(file, payload);
  const helper = earlyExitDroppingCommand(dir, { prefixBytes: 512, drainMs: 80 });

  const withoutHoldLine = new CommandLine({ argv: (script) => [process.execPath, helper, script] });
  await assert.rejects(
    withoutHoldLine.readFile(file, { maxBytes: 64 * 1024, firstByteMs: 5_000, stallMs: 120, afterStderrMarkMs: 80 }),
    /timed out \(512 bytes arrived\)/,
  );

  const withHoldLine = new CommandLine({ argv: (script) => [process.execPath, helper, script], holdAfterMarksMs: 2_000 });
  const lineStart = Date.now();
  const fromLine = await withHoldLine.readFile(file, { maxBytes: 64 * 1024, firstByteMs: 5_000, stallMs: 120, afterStderrMarkMs: 80 });
  const lineElapsed = Date.now() - lineStart;
  assert.deepEqual(fromLine, payload);
  assert.ok(lineElapsed < 1_200, `expected read to return well before the 2000 ms hold, took ${lineElapsed} ms`);

  const shareDir = join(dir, "share");
  const withoutDir = join(dir, "ssh-without");
  const withDir = join(dir, "ssh-with");
  mkdirSync(shareDir);
  mkdirSync(withoutDir);
  mkdirSync(withDir);
  const sshScript = `const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helper)}, command], { stdio: "inherit" });
process.on("SIGTERM", () => { child.kill("SIGTERM"); });
child.on("exit", (code) => process.exit(code ?? 1));`;
  const fakeWithout = scriptedSsh(withoutDir, sshScript);
  const fakeWith = scriptedSsh(withDir, sshScript);

  const limits = {
    firstByteMs: 5_000,
    stallMs: 120,
    afterStderrMarkMs: 80,
    finalFirstByteMs: 5_000,
    finalStallMs: 120,
    finalAfterStderrMarkMs: 80,
    retryDelayMs: 0,
  };
  const sshWithout = new Ssh({ keyPath: "/k", binary: fakeWithout.binary, shareDir, readLimits: limits });
  await assert.rejects(sshWithout.readFile(at("192.0.2.70"), file, { maxBytes: 64 * 1024 }), /timed out \(512 bytes arrived\)/);
  await sshWithout.dispose();

  const sshWith = new Ssh({ keyPath: "/k", binary: fakeWith.binary, shareDir, holdAfterMarksMs: 2_000, readLimits: limits });
  const sshStart = Date.now();
  const fromSsh = await sshWith.readFile(at("192.0.2.71"), file, { maxBytes: 64 * 1024 });
  const sshElapsed = Date.now() - sshStart;
  assert.deepEqual(fromSsh, payload);
  assert.ok(sshElapsed < 1_200, `expected Ssh.readFile to return well before the 2000 ms hold, took ${sshElapsed} ms`);
  const commands = fakeWith.log().filter((entry) => !entry.control);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  await sshWith.dispose();
});

test("holdAfterMarksMs returns well before the hold ends for run, stream, writeFile and failing reads, keeps exit codes and in-box timeouts", async () => {
  const dir = tempDir("hold-after-marks-ops");
  const target = join(dir, "written.txt");
  const holdMs = 3_000;
  const line = new CommandLine({ argv: (script) => ["sh", "-c", script], holdAfterMarksMs: holdMs });

  const okStart = Date.now();
  const ok = await line.run("printf 'hello\\n'");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, "hello\n");
  assert.equal(ok.timedOut, false);
  assert.ok(Date.now() - okStart < 1_500);

  const failStart = Date.now();
  const failed = await line.run("printf 'bad\\n' >&2; exit 42");
  assert.equal(failed.exitCode, 42);
  assert.equal(failed.stderr, "bad\n");
  assert.equal(failed.timedOut, false);
  assert.ok(Date.now() - failStart < 1_500);

  const streamed: string[] = [];
  const streamStart = Date.now();
  const streamResult = await line.stream("printf 'chunk'; exit 7", {
    onOutput: (chunk, from) => {
      if (from === "stdout") streamed.push(Buffer.from(chunk).toString("utf8"));
    },
  });
  assert.equal(streamResult.exitCode, 7);
  assert.equal(streamResult.timedOut, false);
  assert.equal(streamed.join(""), "chunk");
  assert.ok(Date.now() - streamStart < 1_500);

  const writeStart = Date.now();
  await line.writeFile(target, Buffer.from("saved"));
  assert.equal(readFileSync(target, "utf8"), "saved");
  assert.ok(Date.now() - writeStart < 1_500);

  const readFailStart = Date.now();
  await assert.rejects(line.readFile(join(dir, "missing"), { maxBytes: 1024 }), /exit 1/);
  assert.ok(Date.now() - readFailStart < 1_500);

  const timeoutStart = Date.now();
  const inBoxTimedOut = await line.run(command("linux", "sleep 30", { timeoutMs: 200 }), { timeoutMs: 10_200 });
  assert.equal(inBoxTimedOut.exitCode, 124);
  assert.equal(inBoxTimedOut.timedOut, false);
  assert.ok(inBoxTimedOut.durationMs >= 200);
  assert.ok(Date.now() - timeoutStart < 2_000);
});

test("default Ssh and DockerTransport keep their command lines without a hold", async () => {
  const fake = fakeSsh();
  const ran = await fake.ssh.run(at("192.0.2.72"), "printf ok");
  assert.equal(ran.exitCode, 0);
  const sshEntry = fake.log().find((entry) => !entry.control);
  assert.ok(sshEntry);
  assert.doesNotMatch(sshEntry.command, /; sleep [0-9.]+; exit "\$bb_box_status"/);

  const dir = tempDir("docker-no-hold");
  const logFile = join(dir, "docker.log");
  const dockerBinary = join(dir, "docker");
  writeFileSync(logFile, "");
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  writeFileSync(
    dockerBinary,
    `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const script = args[args.length - 1];
fs.appendFileSync(${JSON.stringify(logFile)}, script + "\\n");
const result = spawnSync("sh", ["-c", script], { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  const transport = new DockerTransport(new DockerCli(null, dockerBinary), "box-1");
  const dockerResult = await transport.run("printf ok");
  assert.equal(dockerResult.exitCode, 0);
  const dockerLogged = readFileSync(logFile, "utf8");
  assert.match(dockerLogged, /; exit "\$bb_box_status"/);
  assert.doesNotMatch(dockerLogged, /; sleep [0-9.]+; exit "\$bb_box_status"/);
});

test("holdAfterMarksMs leaves nothing behind past the hold, bounds rapid shared-connection sessions to 8, and preserves macOS timeouts, cancellations, jobs and background processes", async () => {
  const dir = tempDir("hold-after-marks-lifecycle");
  const home = join(dir, "home");
  mkdirSync(home);
  const env = { ...process.env, HOME: home };

  const pidFile = join(dir, "remote.pid");
  const detachedHelper = join(dir, "detached-remote.cjs");
  writeFileSync(
    detachedHelper,
    `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn("sh", ["-c", process.argv[2]], { stdio: ["pipe", "pipe", "pipe"], detached: true });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
process.stdin.pipe(child.stdin);
child.on("exit", (code) => process.exit(code ?? 1));
process.on("SIGTERM", () => process.exit(0));
`,
  );
  const shortHoldMs = 400;
  const shortLine = new CommandLine({
    argv: (script) => [process.execPath, detachedHelper, script],
    env,
    holdAfterMarksMs: shortHoldMs,
  });
  const shortStart = Date.now();
  const shortRan = await shortLine.run("printf done");
  assert.equal(shortRan.exitCode, 0);
  assert.equal(shortRan.stdout, "done");
  assert.ok(Date.now() - shortStart < shortHoldMs);
  const remotePid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(remotePid) && remotePid > 0);
  const pidAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(pidAlive(remotePid), true);
  const exitedAt = await new Promise<number>((resolve) => {
    const checkDeadline = Date.now() + 1_500;
    const tick = () => {
      if (!pidAlive(remotePid) || Date.now() >= checkDeadline) return resolve(Date.now());
      setTimeout(tick, 20);
    };
    tick();
  });
  assert.equal(pidAlive(remotePid), false);
  assert.ok(exitedAt - shortStart >= shortHoldMs - 40);
  assert.ok(exitedAt - shortStart < shortHoldMs + 1_000);

  const shareDir = join(dir, "share");
  mkdirSync(shareDir);
  const rapidFake = fakeSsh({ share: true });
  const rapidSsh = new Ssh({ keyPath: "/k", binary: FAKE_SSH_BINARY, shareDir, holdAfterMarksMs: 1_500 });
  const rapidTarget = at("192.0.2.73");
  const beforeRapid = rapidFake.log().length;
  const rapidStart = Date.now();
  for (let i = 0; i < 12; i++) {
    const res = await rapidSsh.run(rapidTarget, `printf 'c${i}'`);
    assert.equal(res.exitCode, 0);
  }
  const rapidElapsed = Date.now() - rapidStart;
  assert.ok(rapidElapsed < 1_300, `expected 12 rapid commands to return without waiting for the 1500 ms hold, took ${rapidElapsed} ms`);
  const rapidBurst = rapidFake.log().slice(beforeRapid).filter((entry) => !entry.control);
  assert.equal(rapidBurst.length, 12);
  const burstShared = rapidBurst.filter((entry) => entry.args.some((arg) => arg.startsWith("ControlPath=")));
  const burstDirect = rapidBurst.filter((entry) => !entry.args.some((arg) => arg.startsWith("ControlPath=")));
  assert.equal(burstShared.length, 8);
  assert.equal(burstDirect.length, 4);
  await new Promise((resolve) => setTimeout(resolve, 1_700));
  const afterHoldIndex = rapidFake.log().length;
  const afterHold = await rapidSsh.run(rapidTarget, "printf reused");
  assert.equal(afterHold.exitCode, 0);
  const afterEntries = rapidFake.log().slice(afterHoldIndex).filter((entry) => !entry.control);
  assert.equal(afterEntries.length, 1);
  assert.equal(afterEntries[0]!.args.some((arg) => arg.startsWith("ControlPath=")), true);
  const disposeStart = Date.now();
  await rapidSsh.dispose();
  assert.ok(Date.now() - disposeStart < 1_000);

  const unmarkedShareDir = join(dir, "unmarked-share");
  mkdirSync(unmarkedShareDir);
  const unmarkedSsh = new Ssh({
    keyPath: "/k",
    binary: FAKE_SSH_BINARY,
    shareDir: unmarkedShareDir,
    holdAfterMarksMs: (_access, os) => (os === "macos" ? 3_000 : undefined),
  });
  const unmarkedTarget = at("192.0.2.74");
  const beforeUnmarked = rapidFake.log().length;
  for (let i = 0; i < 8; i++) {
    const abort = new AbortController();
    await assert.rejects(
      unmarkedSsh.stream(
        unmarkedTarget,
        "printf started; sleep 30",
        {
          signal: abort.signal,
          onOutput: () => abort.abort(new Error("aborted before marks")),
        },
        "macos",
      ),
      /aborted before marks/,
    );
  }
  const afterAborts = await unmarkedSsh.run(unmarkedTarget, "printf after-aborts", {}, "macos");
  assert.equal(afterAborts.exitCode, 0);
  const unmarkedEntries = rapidFake.log().slice(beforeUnmarked).filter((entry) => !entry.control);
  assert.equal(unmarkedEntries.length, 9);
  for (const entry of unmarkedEntries) {
    assert.equal(entry.args.some((arg) => arg.startsWith("ControlPath=")), true);
  }
  assert.match(unmarkedEntries[8]!.command, /; sleep 3; exit "\$bb_box_status"/);
  const beforeLinuxOs = rapidFake.log().length;
  const linuxOsRes = await unmarkedSsh.run(at("192.0.2.75"), "printf linux-os", {}, "linux");
  assert.equal(linuxOsRes.exitCode, 0);
  const linuxOsEntries = rapidFake.log().slice(beforeLinuxOs).filter((entry) => !entry.control);
  assert.equal(linuxOsEntries.length, 1);
  assert.doesNotMatch(linuxOsEntries[0]!.command, /; sleep [0-9.]+; exit "\$bb_box_status"/);
  const unmarkedDisposeStart = Date.now();
  await unmarkedSsh.dispose();
  assert.ok(Date.now() - unmarkedDisposeStart < 1_000);

  const holdLine = new CommandLine({ argv: (script) => ["sh", "-c", script], env, holdAfterMarksMs: 3_000 });

  const macTimeoutStart = Date.now();
  const macTimed = await holdLine.run(command("macos", "sleep 30", { timeoutMs: 1_000 }), { timeoutMs: 11_000 });
  assert.equal(macTimed.exitCode, 124);
  assert.equal(macTimed.timedOut, false);
  assert.ok(macTimed.durationMs >= 900);
  assert.ok(Date.now() - macTimeoutStart < 3_000);

  const cancelController = new AbortController();
  setTimeout(() => cancelController.abort(new Error("cancelled by test")), 60);
  const cancelStart = Date.now();
  await assert.rejects(holdLine.run("sleep 30", { signal: cancelController.signal }), /cancelled by test/);
  assert.ok(Date.now() - cancelStart < 1_000);

  const jobId = newJobId();
  const jobStart = Date.now();
  const jobRan = await holdLine.run(command("linux", "printf 'job-ok\\n'; exit 9", { job: { id: jobId, forget: [], prune: false } }));
  assert.equal(jobRan.exitCode, 9);
  assert.equal(jobRan.stdout, "job-ok\n");
  assert.ok(Date.now() - jobStart < 1_500);
  const jobReadStart = Date.now();
  const jobRead = await holdLine.run(jobScript(jobId, 4096, "linux"));
  assert.equal(jobRead.exitCode, 0);
  assert.equal(jobRead.stdout, "9\njob-ok\n");
  assert.ok(Date.now() - jobReadStart < 1_500);

  const detachedJobId = newJobId();
  const detachController = new AbortController();
  setTimeout(() => detachController.abort(new Error("detached")), 60);
  await assert.rejects(
    holdLine.run(
      command("linux", "sleep 0.25; printf 'after-detach\\n'; exit 5", { job: { id: detachedJobId, forget: [], prune: false } }),
      { signal: detachController.signal },
    ),
    /detached/,
  );
  let detachedDone = null as { exitCode: number | null; stdout: string } | null;
  const detachDeadline = Date.now() + 2_000;
  while (Date.now() < detachDeadline) {
    const polled = await holdLine.run(jobScript(detachedJobId, 4096, "linux"));
    if (polled.exitCode === 0) {
      detachedDone = polled;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(detachedDone);
  assert.equal(detachedDone.stdout, "5\nafter-detach\n");

  const bgPidFile = join(dir, "bg.pid");
  const bgStart = Date.now();
  const bgRan = await holdLine.run(`(sleep 5) & echo $! > ${quote(bgPidFile)}; printf 'foreground\\n'`);
  assert.equal(bgRan.exitCode, 0);
  assert.equal(bgRan.stdout, "foreground\n");
  assert.ok(Date.now() - bgStart < 1_500);
  const bgPid = Number(readFileSync(bgPidFile, "utf8").trim());
  assert.ok(Number.isInteger(bgPid) && bgPid > 0);
  try {
    assert.equal(pidAlive(bgPid), true);
  } finally {
    try {
      process.kill(bgPid, "SIGKILL");
    } catch {}
  }
});
