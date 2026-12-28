import "./check-test-machine.mjs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { boxFileSum, BOX_FILE_SUM_TIMEOUT_MS, writePart } from "../src/core/copy.ts";
import { readFileScript, readFileSummedScript, removeStagedCommand, scriptText, splitSummedRead, stageCommand, stagedCommand, stagedName, writeFileScript, writeFileSummedScript, writePartScript } from "../src/transports/powershell.ts";
import { CommandLine, EndMark, READ_STALL_MS, READ_TIMEOUT_MS, endMarked } from "../src/transports/process.ts";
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

test("a long script whose staging fails reports that the command did not run and checks reachability on exit 255", async () => {
  const { ssh, log, down, windows, dir } = fakeSsh();
  windows("192.0.2.32");
  down("192.0.2.32");
  await assert.rejects(
    ssh.run(at("192.0.2.32"), `: ${"x".repeat(40_000)}`, {}, "windows"),
    (error: unknown) => error instanceof SshError && error.failure?.exitCode === 255 && /The command did not run: .*Connection refused/.test(error.message),
  );
  assert.ok(log().every((entry) => !entry.command.includes("ReadAllText")), "the script is not run");
  await assert.rejects(
    ssh.stream(at("192.0.2.32"), `: ${"x".repeat(40_000)}`, { onOutput: () => {} }, "windows"),
    (error: unknown) => error instanceof SshError && error.failure?.exitCode === 255 && /The command did not run: .*Connection refused/.test(error.message),
  );
  assert.ok(log().every((entry) => !entry.command.includes("ReadAllText")), "the streamed script is not run");

  const transport = new SshTransport(ssh, at("192.0.2.32"), "windows");
  await assert.rejects(
    transport.run(`: ${"x".repeat(40_000)}`),
    (error: unknown) => error instanceof TransportError && error.code === "unreachable",
  );
  await assert.rejects(
    transport.stream(`: ${"x".repeat(40_000)}`, { onOutput: () => {} }),
    (error: unknown) => error instanceof TransportError && error.code === "unreachable",
  );

  const resetHost = "192.0.2.39";
  windows(resetHost);
  mkdirSync(join(dir, "stage-override"), { recursive: true });
  writeFileSync(join(dir, "stage-override", resetHost), "#!/bin/sh\necho 'Connection reset by peer' >&2\nexit 255\n", { mode: 0o755 });
  const resetTransport = new SshTransport(ssh, at(resetHost), "windows");
  const beforeReset = log().length;
  await assert.rejects(
    resetTransport.run(`: ${"x".repeat(40_000)}`),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: Connection reset by peer",
  );
  await assert.rejects(
    resetTransport.stream(`: ${"x".repeat(40_000)}`, { onOutput: () => {} }),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: Connection reset by peer",
  );
  const resetEntries = log().slice(beforeReset).filter((entry) => entry.target === `box@${resetHost}`);
  assert.equal(resetEntries.length, 6, "each failed staging is followed by one removal, one reachability probe and no staged execution");
  assert.equal(resetEntries.filter((entry) => entry.command.includes("foreach($n in @(")).length, 2);
  assert.ok(resetEntries.every((entry) => !entry.command.includes("ReadAllText")));
  await ssh.dispose();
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
  await ssh.dispose();
});

/** A sh stand-in for PowerShell that writes and reads files as BB Box's Windows file copies do, and runs any other script with sh. */
const FILES = String.raw`p=$(printf '%s' "$1" | sed -n "1s/^try{\$p=\$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('\(.*\)');if(\[IO.Directory\].*/\1/p" | sed "s/''/'/g")
bytes=$(printf '%s' "$1" | sed -n 's/.*\$rem=\([0-9][0-9]*\);.*/\1/p')
read_in() { if [ -n "$bytes" ]; then head -c "$bytes"; elif printf '%s' "$1" | grep -q 'WriteAllBytes(\$p,\[byte\[\]\]@())'; then :; else cat; fi; }
sum() { printf '%s %s' "$(sha256sum < "$p" | cut -d' ' -f1)" "$(wc -c < "$p" | tr -d ' ')"; }
case "$1" in
  *OpenStandardInput*Get-FileHash*|*WriteAllBytes*Get-FileHash*) mkdir -p "$(dirname "$p")" && read_in "$1" > "$p" && sum ;;
  *OpenStandardOutput*Get-FileHash*) cat -- "$p" && printf '\n' && sum ;;
  *OpenStandardInput*|*WriteAllBytes*) mkdir -p "$(dirname "$p")" && read_in "$1" > "$p" ;;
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
  assert.equal(script(written!.command), scriptText(writeFileScript("dir with space/it's.bin", data.length)));
  assert.match(writeFileScript("it's", 1), /FromPSPath\('it''s'\)/, "a quote in the path is doubled");

  assert.deepEqual(await box.readFile("dir with space/it's.bin", { maxBytes: 512 }), Buffer.from(data));
  assert.equal(script(log()[1]!.command), scriptText(readFileScript("dir with space/it's.bin")));
  await assert.rejects(box.readFile("dir with space/it's.bin", { maxBytes: 100 }), /^SshError: dir with space\/it's.bin is larger than 100 bytes\.$/);
  await assert.rejects(box.readFile("missing.bin", { maxBytes: 100 }), (error: unknown) => error instanceof SshError && /^Could not read missing.bin: exit 1 \(.*No such file/.test(error.message));

  // A path too long for the command line is staged first, and a failed staging is an error.
  windows("192.0.2.36");
  down("192.0.2.36");
  const long = "x".repeat(30_000);
  await assert.rejects(ssh.writeFile(at("192.0.2.36"), long, data, {}, "windows"), (error: unknown) => error instanceof SshError && error.message.startsWith(`Could not write ${long}: exit 255 (ssh: connect to host 192.0.2.36`));
  assert.ok(log().filter((entry) => entry.target === "box@192.0.2.36").every((entry) => !entry.command.includes("ReadAllText")), "the copy is not run");
  down("192.0.2.35");
  await assert.rejects(box.writeFile("x", data), (error: unknown) => error instanceof TransportError && error.code === "unreachable");
  await ssh.dispose();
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
  assert.equal(script(log()[0]!.command), scriptText(writeFileSummedScript("in dir/it's.bin", data.length)));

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
  await assert.rejects(line.readFile("/tmp/file", { maxBytes: 1024, timeoutMs: 10_000 }), /Could not read \/tmp\/file: the connection ended before all of it arrived/);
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

function stderrAfterBurstStallingHelper(dir: string, prefixBytes: number): string {
  const helper = join(dir, "stderr-after-burst.cjs");
  writeFileSync(
    helper,
    `const { spawn } = require("node:child_process");
const script = process.argv[2] || "";
const prefixBytes = ${prefixBytes};
const child = spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "pipe"], detached: true });
let sentPrefix = 0;
let held = [];
let poisoned = false;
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
  if (poisoned) return;
  if (sentPrefix < prefixBytes) {
    const take = Math.min(chunk.length, prefixBytes - sentPrefix);
    process.stdout.write(chunk.subarray(0, take));
    sentPrefix += take;
    if (take < chunk.length) held.push(chunk.subarray(take));
  } else {
    held.push(chunk);
  }
});
child.stderr.on("data", (chunk) => {
  if (chunk.length > 0 && (sentPrefix > 0 || held.length > 0)) {
    poisoned = true;
    held = [];
  }
  process.stderr.write(chunk);
});
child.on("close", (code) => {
  if (poisoned) {
    setInterval(() => {}, 60000);
    return;
  }
  for (const part of held) process.stdout.write(part);
  process.exit(code ?? 1);
});
`,
    { mode: 0o755 },
  );
  return helper;
}

test("a read that stalls whenever stderr is written after a stdout burst fails with main's wrapper and arrives whole with the read wrapper", async () => {
  const dir = tempDir("read-no-stderr-mark");
  const file = join(dir, "burst.bin");
  const payload = Buffer.alloc(32 * 1024, 0x61);
  writeFileSync(file, payload);
  const helper = stderrAfterBurstStallingHelper(dir, 512);

  const mainWrapperLine = new CommandLine({
    argv: (script) => {
      const legacy = script.replace('[ "$bb_box_status" -eq 0 ] || ', "");
      return [process.execPath, helper, legacy];
    },
  });
  await assert.rejects(
    mainWrapperLine.readFile(file, { maxBytes: 64 * 1024, stallMs: 1_500 }),
    /Could not read .*: timed out \(512 bytes arrived\)\./,
  );

  const newWrapperLine = new CommandLine({ argv: (script) => [process.execPath, helper, script] });
  const fromLine = await newWrapperLine.readFile(file, { maxBytes: 64 * 1024, stallMs: 1_500 });
  assert.deepEqual(fromLine, payload);

  const shareDir = join(dir, "share");
  const sshDir = join(dir, "ssh-bin");
  mkdirSync(shareDir);
  mkdirSync(sshDir);
  const fake = scriptedSsh(
    sshDir,
    `const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helper)}, command], { stdio: "inherit" });
process.on("SIGTERM", () => { child.kill("SIGTERM"); });
child.on("exit", (code) => process.exit(code ?? 1));`,
  );
  const ssh = new Ssh({ keyPath: "/k", binary: fake.binary, shareDir, readStallMs: 1_500 });
  const fromSsh = await ssh.readFile(at("192.0.2.80"), file, { maxBytes: 64 * 1024 });
  assert.deepEqual(fromSsh, payload);
  await ssh.dispose();
});

test("a working read writes zero bytes to stderr, a missing file still reports its stderr error text, and run, stream and writeFile keep main's command line byte for byte", async () => {
  const dir = tempDir("read-stderr-and-wrappers");
  const file = join(dir, "hello.txt");
  writeFileSync(file, "hello world\n");

  const mainExact =
    '"${SHELL:-/bin/sh}" -c \'echo hi\' </dev/null; bb_box_status=$?; ' +
    "printf '%s%s%s\\n' 'bb-box-e' 'nd-1234:' \"$bb_box_status\"; " +
    "printf '%s%s%s\\n' 'bb-box-e' 'nd-1234:' \"$bb_box_status\" >&2; exit \"$bb_box_status\"";
  assert.equal(endMarked("echo hi", "bb-box-end-1234:", false), mainExact);
  assert.equal(
    endMarked("echo hi", "bb-box-end-1234:", false, true),
    mainExact.replace("printf '%s%s%s\\n' 'bb-box-e' 'nd-1234:' \"$bb_box_status\" >&2", '[ "$bb_box_status" -eq 0 ] || printf \'%s%s%s\\n\' \'bb-box-e\' \'nd-1234:\' "$bb_box_status" >&2'),
  );

  let readScript = "";
  const capturingReadLine = new CommandLine({
    argv: (script) => {
      readScript = script;
      return ["sh", "-c", script];
    },
  });
  const got = await capturingReadLine.readFile(file, { maxBytes: 1024 });
  assert.equal(got.toString("utf8"), "hello world\n");
  const rawRead = spawnSync("sh", ["-c", readScript]);
  assert.equal(rawRead.status, 0);
  assert.equal(rawRead.stderr.length, 0);

  const line = new CommandLine({ argv: (script) => ["sh", "-c", script] });
  const missing = join(dir, "does-not-exist");
  await assert.rejects(line.readFile(missing, { maxBytes: 1024 }), /Could not read .*does-not-exist: exit 1 \(.*No such file or directory/i);

  const fake = fakeSsh();
  await assert.rejects(fake.ssh.readFile(at("192.0.2.82"), missing, { maxBytes: 1024 }), /Could not read .*does-not-exist: exit 1 \(.*No such file or directory/i);

  const noPerm = join(dir, "no-perm");
  const denyCatScript = '#!/bin/sh\n[ "$1" = "--" ] && shift\nprintf \'cat: %s: Permission denied\\n\' "$1" >&2\nexit 1\n';
  const denyBin = join(dir, "deny-bin");
  mkdirSync(denyBin);
  writeFileSync(join(denyBin, "cat"), denyCatScript, { mode: 0o755 });
  const denyLine = new CommandLine({
    argv: (script) => ["sh", "-c", script],
    env: { ...process.env, PATH: `${denyBin}:${process.env.PATH ?? ""}` },
  });
  await assert.rejects(denyLine.readFile(noPerm, { maxBytes: 1024 }), /Could not read .*no-perm: exit 1 \(cat: .*no-perm: Permission denied\)\./);

  const hostBin = join(fake.home("192.0.2.83"), "bin");
  mkdirSync(hostBin, { recursive: true });
  writeFileSync(join(hostBin, "cat"), denyCatScript, { mode: 0o755 });
  await assert.rejects(fake.ssh.readFile(at("192.0.2.83"), noPerm, { maxBytes: 1024 }), /Could not read .*no-perm: exit 1 \(cat: .*no-perm: Permission denied\)\./);

  const openAfterStdoutMark = new CommandLine({
    argv: (script) => {
      const match = [...script.matchAll(/printf '%s%s%s\\n' '([^']*)' '([^']*)'/g)][0]!;
      const mark = `${match[1]}${match[2]}`;
      return ["sh", "-c", `printf 'whole-file'; printf '%s0\\n' ${quote(mark)}; while :; do sleep 60; done`];
    },
  });
  const gotOpen = await openAfterStdoutMark.readFile("/tmp/open", { maxBytes: 1024, stallMs: 1_500, timeoutMs: 5_000 });
  assert.equal(gotOpen.toString("utf8"), "whole-file");

  const seen: string[] = [];
  const recordingLine = new CommandLine({
    argv: (script) => {
      seen.push(script);
      return ["sh", "-c", script];
    },
  });
  await recordingLine.run("printf ok");
  await recordingLine.stream("printf ok", { onOutput: () => {} });
  await recordingLine.writeFile(join(dir, "out.txt"), Buffer.from("saved"));
  assert.equal(seen.length, 3);
  for (const script of seen) {
    assert.doesNotMatch(script, /\[ "\$bb_box_status" -eq 0 \] \|\|/);
    assert.match(script, /; printf '%s%s%s\\n' '[^']+' '[^']+' "\$bb_box_status" >&2; exit "\$bb_box_status"$/);
  }
});

test("a read stall reports timed out with bytes in the 45 s silence limit, retires the shared connection without killing active commands, slow moving output finishes, and an abort stops at once", async () => {
  assert.equal(READ_TIMEOUT_MS, 120_000);
  assert.equal(READ_STALL_MS, 45_000);
  const dir = tempDir("read-stall-and-retire");

  const firstByteStall = new CommandLine({
    argv: () => ["sh", "-c", "while :; do sleep 60; done"],
  });
  const firstStart = Date.now();
  await assert.rejects(
    firstByteStall.readFile("/tmp/silent", { maxBytes: 1024, stallMs: 150, timeoutMs: 5_000 }),
    /Could not read \/tmp\/silent: timed out \(0 bytes arrived\)\./,
  );
  assert.ok(Date.now() - firstStart < 3_000);

  const midStall = new CommandLine({
    argv: () => ["sh", "-c", "printf 'partial-12'; while :; do sleep 60; done"],
  });
  const midStart = Date.now();
  await assert.rejects(
    midStall.readFile("/tmp/partial", { maxBytes: 1024, stallMs: 1_000, timeoutMs: 5_000 }),
    /Could not read \/tmp\/partial: timed out \(10 bytes arrived\)\./,
  );
  assert.ok(Date.now() - midStart < 4_000);

  const trickle = new CommandLine({
    argv: (script) => {
      const match = [...script.matchAll(/printf '%s%s%s\\n' '([^']*)' '([^']*)'/g)][0]!;
      const mark = `${match[1]}${match[2]}`;
      return [
        "sh",
        "-c",
        `i=0; while [ "$i" -lt 6 ]; do printf 'ab'; i=$((i + 1)); sleep 0.35; done; printf '%s0\\n' ${quote(mark)}`,
      ];
    },
  });
  const moved = await trickle.readFile("/tmp/slow", { maxBytes: 1024, stallMs: 1_500, timeoutMs: 10_000 });
  assert.equal(moved.toString("utf8"), "ab".repeat(6));

  const pausedLink = new CommandLine({
    argv: (script) => {
      const match = [...script.matchAll(/printf '%s%s%s\\n' '([^']*)' '([^']*)'/g)][0]!;
      const mark = `${match[1]}${match[2]}`;
      return [
        "sh",
        "-c",
        `sleep 0.5; printf 'p1-'; sleep 0.5; printf 'p2-'; sleep 0.5; printf 'p3-'; sleep 0.5; printf 'p4'; printf '%s0\\n' ${quote(mark)}`,
      ];
    },
  });
  const afterPauses = await pausedLink.readFile("/tmp/paused-link", { maxBytes: 1024, stallMs: 1_500, timeoutMs: 10_000 });
  assert.equal(afterPauses.toString("utf8"), "p1-p2-p3-p4");

  const abortController = new AbortController();
  setTimeout(() => abortController.abort(new Error("aborted read")), 60);
  const abortStart = Date.now();
  await assert.rejects(
    firstByteStall.readFile("/tmp/abort", { maxBytes: 1024, stallMs: 5_000, timeoutMs: 10_000, signal: abortController.signal }),
    /aborted read/,
  );
  assert.ok(Date.now() - abortStart < 3_000);

  const shareDir = join(dir, "share");
  const sshDir = join(dir, "ssh-bin");
  mkdirSync(shareDir);
  mkdirSync(sshDir);
  const fake = scriptedSsh(
    sshDir,
    `const markMatches = [...command.matchAll(/printf '%s%s%s\\\\n' '([^']*)' '([^']*)'/g)];
const mark = markMatches.length ? markMatches[0][1] + markMatches[0][2] : "";
if (command.includes("long-sibling")) {
  setTimeout(() => {
    process.stdout.write("sibling-ok\\n" + mark + "0\\n");
    process.stderr.write(mark + "0\\n");
    process.exit(0);
  }, 2000);
  return;
}
if (command.includes("stalled-file")) {
  process.stdout.write("123456");
  setInterval(() => {}, 60000);
  return;
}
if (command.includes("incomplete-file")) {
  process.stdout.write("cut-short");
  process.exit(0);
}
if (command.includes("failed-hang-file")) {
  process.stdout.write(mark + "1\\n");
  process.stderr.write("cat: failed-hang-file: Permission denied\\n");
  setInterval(() => {}, 60000);
  return;
}
process.stdout.write("next-ok\\n" + mark + "0\\n");
process.stderr.write(mark + "0\\n");
process.exit(0);`,
  );
  const ssh = new Ssh({ keyPath: "/k", binary: fake.binary, shareDir, readStallMs: 1_000 });
  const target = at("192.0.2.81");

  const warm = await ssh.run(target, "printf warm");
  assert.equal(warm.exitCode, 0);
  const firstControl = fake.log().find((entry) => !entry.control)?.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(firstControl);

  const sibling = ssh.run(target, "printf long-sibling");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const err = await ssh.readFile(target, "stalled-file", { maxBytes: 1024 }).catch((thrown: unknown) => thrown);
  assert.ok(err instanceof SshError);
  assert.match(err.message, /timed out \(6 bytes arrived\)\./);
  assert.equal(err.failure?.kind, "stalled");
  assert.equal(err.failure?.bytes, 6);

  const siblingResult = await sibling;
  assert.equal(siblingResult.exitCode, 0);
  assert.equal(siblingResult.stdout, "sibling-ok\n");

  const after = await ssh.run(target, "printf after-retire");
  assert.equal(after.exitCode, 0);
  const afterControl = fake.log().filter((entry) => !entry.control).at(-1)?.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(afterControl);
  assert.notEqual(afterControl, firstControl);

  const incompleteErr = await ssh.readFile(target, "incomplete-file", { maxBytes: 1024 }).catch((thrown: unknown) => thrown);
  assert.ok(incompleteErr instanceof SshError);
  assert.equal(incompleteErr.message, "Could not read incomplete-file: the connection ended before all of it arrived.");
  assert.equal(incompleteErr.failure?.kind, "incomplete");
  const afterIncomplete = await ssh.run(target, "printf after-incomplete");
  assert.equal(afterIncomplete.exitCode, 0);
  const thirdControl = fake.log().filter((entry) => !entry.control).at(-1)?.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(thirdControl);
  assert.notEqual(thirdControl, afterControl);

  const failedHangErr = await ssh.readFile(target, "failed-hang-file", { maxBytes: 1024 }).catch((thrown: unknown) => thrown);
  assert.ok(failedHangErr instanceof SshError);
  assert.match(failedHangErr.message, /Could not read failed-hang-file: exit 1 \(cat: failed-hang-file: Permission denied\)\./);
  assert.equal(failedHangErr.failure?.kind, "exit");
  assert.equal(failedHangErr.failure?.stalled, true);
  const afterFailedHang = await ssh.run(target, "printf after-failed-hang");
  assert.equal(afterFailedHang.exitCode, 0);
  const fourthControl = fake.log().filter((entry) => !entry.control).at(-1)?.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(fourthControl);
  assert.notEqual(fourthControl, thirdControl);
  await ssh.dispose();
});

test("statusFromMark still refuses run, stream and writeFile when a launcher exits 0 without a mark while a child holds pipes open until timeout", async () => {
  const missingStatus = "the launcher exited without an exit status";
  const line = new CommandLine({
    argv: () => ["sh", "-c", "(sleep 5) & exit 0"],
    statusFromMark: true,
    missingStatus,
  });
  await assert.rejects(line.run("true", { timeoutMs: 500 }), new RegExp(missingStatus));
  await assert.rejects(line.stream("true", { timeoutMs: 500, onOutput: () => {} }), new RegExp(missingStatus));
  await assert.rejects(line.writeFile("/tmp/out", Buffer.from("data"), { timeoutMs: 500 }), new RegExp(missingStatus));

  const failingWrite = new CommandLine({ argv: (script) => ["sh", "-c", script] });
  const writeErr = await failingWrite.writeFile("/tmp/no-write", Buffer.from("x"), { script: "echo write-failed >&2; exit 2" }).catch((thrown: unknown) => thrown);
  assert.ok(writeErr instanceof Error && "failure" in writeErr);
  assert.deepEqual((writeErr as { failure?: unknown }).failure, { kind: "exit", exitCode: 2, stderr: "write-failed\n" });
});

test("boxFileSum accepts a parsed sum on exit 0 even when timedOut is set, reports timed out when no sum parsed, and passes its optional limit", async () => {
  const timeouts: (number | undefined)[] = [];
  const fakeTransport = (result: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }): CommandTransport =>
    ({
      run: async (_script: string, options?: { timeoutMs?: number }) => {
        timeouts.push(options?.timeoutMs);
        return { ...result, durationMs: 1, truncated: false };
      },
    }) as CommandTransport;

  await assert.rejects(
    boxFileSum(fakeTransport({ exitCode: 0, stdout: "", stderr: "", timedOut: true }), "linux", "/tmp/a", undefined, 45_000),
    /Box could not read \/tmp\/a: timed out\./,
  );
  const hash = "a".repeat(64);
  const parsedTimedOut = await boxFileSum(
    fakeTransport({ exitCode: 0, stdout: `${hash} 10\n`, stderr: "", timedOut: true }),
    "linux",
    "/tmp/b",
    undefined,
    45_000,
  );
  assert.deepEqual(parsedTimedOut, { sha256: hash, bytes: 10 });
  const parsedOk = await boxFileSum(fakeTransport({ exitCode: 0, stdout: `${hash} 10\n`, stderr: "", timedOut: false }), "linux", "/tmp/c");
  assert.deepEqual(parsedOk, { sha256: hash, bytes: 10 });
  assert.deepEqual(timeouts, [45_000, 45_000, BOX_FILE_SUM_TIMEOUT_MS]);
});

test("Windows staging and file-write scripts read an exact byte count with a per-read progress stall timeout and write empty files without reading stdin", () => {
  for (const script of [
    stageCommand("bb-box-1.ps1", 1234, 30_000),
    writeFileScript("a.bin", 1234, 45_000),
    writeFileSummedScript("a.bin", 1234, 45_000),
  ]) {
    assert.match(script, /\$rem=1234;/);
    assert.match(script, /\$in\.ReadAsync\(\$buf,0,\[Math\]::Min\(\$buf\.Length,\$rem\)\)/);
    assert.match(script, /\$rt\.Wait\((?:30000|45000)\)/);
    assert.match(script, /if\(-not \$why\)\{\$f\.Flush\(\)\}\}catch\{\$e=\$_\.Exception;if\(\$e\.InnerException\)\{\$e=\$e\.InnerException\};\$why=\$e\.Message\.TrimEnd\('\.'\)\}finally\{if\(\$f\)\{try\{\$f\.Close\(\)\}catch\{if\(-not \$why\)\{\$e=\$_\.Exception;if\(\$e\.InnerException\)\{\$e=\$e\.InnerException\};\$why=\$e\.Message\.TrimEnd\('\.'\)\}\}\}\};/);
    assert.match(script, /if\(\$why\)\{if\(\$f\)\{Remove-Item -LiteralPath \$p -Force -ErrorAction Ignore\};/);
    assert.match(script, /\[Environment\]::Exit\(1\)/);
  }
  for (const emptyScript of [
    stageCommand("bb-box-0.ps1", 0),
    writeFileScript("empty.bin", 0),
    writeFileSummedScript("empty.bin", 0),
  ]) {
    assert.ok(!emptyScript.includes("OpenStandardInput"));
    assert.match(emptyScript, /\[IO\.File\]::WriteAllBytes/);
  }
  const stagedWithPrune = stageCommand("bb-box-0123456789abcdef.ps1", 1234, 30_000);
  assert.match(stagedWithPrune, /\^bb-box-\[0-9a-f\]\{16\}\\\.ps1\(\?:\\\.gone\)\?\$/);
  assert.match(stagedWithPrune, /-cmatch/);
  assert.match(stagedWithPrune, /AddMinutes\(-10\)/);
  assert.match(stagedWithPrune, /\$m=\$p\+'\.gone';if\(Test-Path -LiteralPath \$m\)\{Remove-Item -LiteralPath \$p,\$m -Force -ErrorAction Ignore\}/);
  const removeCmd = removeStagedCommand(["bb-box-0123456789abcdef.ps1", "bb-box-fedcba9876543210.ps1"]);
  assert.match(removeCmd, /\[IO\.File\]::WriteAllBytes\(\$m,\[byte\[\]\]@\(\)\)/);
  assert.match(removeCmd, /Remove-Item -LiteralPath \$p -Force -ErrorAction Stop;Remove-Item -LiteralPath \$m -Force -ErrorAction Ignore/);
  const partScript = writePartScript("stream.bin");
  assert.match(partScript, /\[Console\]::OpenStandardInput\(\)\.CopyTo\(\$f\)/);
  assert.doesNotMatch(partScript, /ReadAsync/);
  const stagedNoDetach = stagedCommand("bb-box-1.ps1", false);
  assert.match(
    stagedNoDetach,
    /try\{\$s=\[IO\.File\]::ReadAllText\(\$p,\[Text\.Encoding\]::UTF8\)\}catch\{\[Console\]::Error\.WriteLine\('bb-box: the command did not run: '\+\$_\.Exception\.Message\);exit 1\};/,
  );
  assert.doesNotMatch(stagedNoDetach, /function Start-Detached/);
  assert.match(stagedCommand("bb-box-1.ps1", true), /function Start-Detached/);
});

test("Windows staging and file writes hold stdin open until exit on the shared connection, while non-empty user stdin dials directly", async () => {
  const { ssh, log, dir, windows, powershell } = fakeSsh({ share: true });
  const host = "192.0.2.80";
  windows(host);
  const stdinStateFile = join(dir, "stdin-open-check");
  const checkOpenScript = `#!/bin/sh
exec node -e '
const fs = require("node:fs");
const outPath = "tmp/" + process.argv[1];
const want = Number(process.argv[2]);
const statePath = process.argv[3];
const chunks = [];
let got = 0;
let done = false;
process.stdin.on("data", (chunk) => {
  chunks.push(chunk);
  got += chunk.length;
  if (got >= want && !done) {
    done = true;
    fs.writeFileSync(outPath, Buffer.concat(chunks).subarray(0, want));
    setTimeout(() => {
      fs.writeFileSync(statePath, "open");
      process.exit(0);
    }, 150);
  }
});
process.stdin.on("end", () => {
  fs.writeFileSync(statePath, "eof");
  process.exit(0);
});
' "$1" "$2" '${stdinStateFile}'
`;
  mkdirSync(join(dir, "stage-override"), { recursive: true });
  const overridePath = join(dir, "stage-override", host);
  writeFileSync(overridePath, checkOpenScript, { mode: 0o755 });
  const target = at(host);
  await ssh.answers(target, undefined, "windows");
  const longScript = `: ${"x".repeat(40_000)}\necho staged-ok`;
  const ranWithOpenCheck = await ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows");
  assert.equal(ranWithOpenCheck.exitCode, 0);
  assert.equal(ranWithOpenCheck.stdout, "staged-ok\n");
  assert.equal(readFileSync(stdinStateFile, "utf8"), "open");
  rmSync(overridePath);

  const ranStaged = await ssh.run(target, longScript, { timeoutMs: 10_000 }, "windows");
  assert.equal(ranStaged.exitCode, 0);
  assert.equal(ranStaged.stdout, "staged-ok\n");

  const entriesAfterStaged = log().filter((entry) => !entry.control);
  const stageEntry = entriesAfterStaged.at(-2)!;
  const runEntry = entriesAfterStaged.at(-1)!;
  assert.ok(stageEntry.args.some((arg) => arg.startsWith("ControlPath=")));
  assert.ok(runEntry.args.some((arg) => arg.startsWith("ControlPath=")));

  const beforeEmptyStdin = log().filter((entry) => !entry.control).length;
  const emptyStdin = await ssh.run(target, "echo no-stdin", { stdin: Buffer.alloc(0) }, "windows");
  assert.equal(emptyStdin.exitCode, 0);
  const emptyEntry = log().filter((entry) => !entry.control)[beforeEmptyStdin]!;
  assert.ok(emptyEntry.args.some((arg) => arg.startsWith("ControlPath=")));

  const beforeUserStdin = log().filter((entry) => !entry.control).length;
  const userStdin = await ssh.run(target, "cat", { stdin: Buffer.from("user-bytes") }, "windows");
  assert.equal(userStdin.exitCode, 0);
  assert.equal(userStdin.stdout, "user-bytes");
  const userRunEntry = log().filter((entry) => !entry.control)[beforeUserStdin]!;
  assert.ok(userRunEntry.args.includes("ControlMaster=no"));
  assert.ok(userRunEntry.args.includes("ControlPath=none"));

  const beforeStreamStdin = log().filter((entry) => !entry.control).length;
  const chunks: string[] = [];
  const streamed = await ssh.stream(target, "cat", { stdin: Buffer.from("stream-bytes"), onOutput: (chunk) => chunks.push(Buffer.from(chunk).toString()) }, "windows");
  assert.equal(streamed.exitCode, 0);
  assert.equal(chunks.join(""), "stream-bytes");
  const userStreamEntry = log().filter((entry) => !entry.control)[beforeStreamStdin]!;
  assert.ok(userStreamEntry.args.includes("ControlMaster=no"));
  assert.ok(userStreamEntry.args.includes("ControlPath=none"));

  const wildcardConfig = join(dir, "ssh_config");
  writeFileSync(wildcardConfig, "Host *\n  ControlMaster auto\n  ControlPath ~/.ssh/cm-%C\n  ControlPersist 5m\n");
  for (const directEntry of [userRunEntry, userStreamEntry]) {
    const resolved = spawnSync("ssh", ["-G", "-F", wildcardConfig, ...directEntry.args, directEntry.target], { encoding: "utf8" });
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.match(resolved.stdout, /^controlmaster (?:false|no)$/m);
    assert.doesNotMatch(resolved.stdout, /^controlpath (?!none$)/m);
  }

  powershell(host, FILES);
  const beforeWrite = log().filter((entry) => !entry.control).length;
  await ssh.writeFile(target, "shared.bin", Buffer.from("file-bytes"), {}, "windows");
  await ssh.writeFileSummed(target, "summed.bin", Buffer.from("summed-bytes"), {}, "windows");
  const writeEntries = log().filter((entry) => !entry.control).slice(beforeWrite);
  assert.equal(writeEntries.length, 2);
  assert.ok(writeEntries.every((entry) => entry.args.some((arg) => arg.startsWith("ControlPath="))));

  const transport = new SshTransport(ssh, target, "windows");
  const beforeParts = log().filter((entry) => !entry.control).length;
  const bigChunk = Buffer.alloc(14_000, 0x61);
  const smallChunk = Buffer.from("b");
  const [bigSum, smallSum] = await Promise.all([
    writePart(transport, "windows", "big.bin", (async function* () { yield bigChunk; })()),
    writePart(transport, "windows", "small.bin", (async function* () { yield smallChunk; })()),
  ]);
  assert.equal(bigSum.bytes, 14_000);
  assert.equal(smallSum.bytes, 1);
  const partEntries = log().filter((entry) => !entry.control).slice(beforeParts);
  assert.equal(partEntries.length, 2);
  for (const partEntry of partEntries) {
    assert.ok(partEntry.args.includes("ControlMaster=no"));
    assert.ok(partEntry.args.includes("ControlPath=none"));
    const resolved = spawnSync("ssh", ["-G", "-F", wildcardConfig, ...partEntry.args, partEntry.target], { encoding: "utf8" });
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.match(resolved.stdout, /^controlmaster (?:false|no)$/m);
    assert.doesNotMatch(resolved.stdout, /^controlpath (?!none$)/m);
  }

  await ssh.dispose();
});

test("a failed or timed-out Windows staging reports that the command did not run and retires the shared connection without ending active commands", async () => {
  const { ssh, log, dir, windows } = fakeSsh({ share: true });
  const host = "192.0.2.81";
  windows(host);
  const target = at(host);
  await ssh.answers(target, undefined, "windows");
  const initialControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(initialControl);

  mkdirSync(join(dir, "stage-override"), { recursive: true });
  const overridePath = join(dir, "stage-override", host);
  writeFileSync(overridePath, "#!/bin/sh\necho 'bb-box: the command did not run: no input arrived within 30 s.' >&2\nexit 1\n", { mode: 0o755 });
  const sibling = ssh.run(target, "sleep 0.4; echo sibling-ok", { timeoutMs: 5_000 }, "windows");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: no input arrived within 30 s.",
  );
  const siblingResult = await sibling;
  assert.equal(siblingResult.exitCode, 0);
  assert.equal(siblingResult.stdout, "sibling-ok\n");
  assert.equal(log().filter((entry) => entry.control === "exit").length, 0);

  const afterFailure = await ssh.run(target, "echo fresh", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterFailure.exitCode, 0);
  const nextControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(nextControl && nextControl !== initialControl);

  writeFileSync(overridePath, "#!/bin/sh\nsleep 10\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 300 }, "windows"),
    (error: unknown) => error instanceof SshError && /The command did not run: sending its text to the box timed out after 1 s\./.test(error.message),
  );
  const afterTimeout = await ssh.run(target, "echo fresh-2", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterTimeout.exitCode, 0);
  const thirdControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(thirdControl && thirdControl !== nextControl);

  writeFileSync(overridePath, "#!/bin/sh\n(sleep 2) &\nexit 0\n", { mode: 0o755 });
  const beforeTimedZero = log().filter((entry) => !entry.control).length;
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 250 }, "windows"),
    (error: unknown) => error instanceof SshError && /The command did not run: sending its text to the box timed out after 1 s\./.test(error.message),
  );
  const timedZeroEntries = log().filter((entry) => !entry.control).slice(beforeTimedZero);
  assert.ok(timedZeroEntries.every((entry) => !entry.command.includes("ReadAllText")), "a staging that timed out after exit 0 must not run the staged script");
  assert.ok(timedZeroEntries.some((entry) => entry.command.includes("Remove-Item -LiteralPath $p")));

  const afterTimedZero = await ssh.run(target, "echo fresh-3", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterTimedZero.exitCode, 0);
  const fourthControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(fourthControl && fourthControl !== thirdControl);

  writeFileSync(overridePath, "#!/bin/sh\necho 'bb-box: the command did not run: There is not enough space on the disk.' >&2\nexit 1\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: There is not enough space on the disk.",
  );
  const afterDiskFull = await ssh.run(target, "echo fresh-4", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterDiskFull.exitCode, 0);
  const afterDiskFullControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.equal(afterDiskFullControl, fourthControl, "a full disk in the box keeps the shared connection");

  writeFileSync(overridePath, "#!/bin/sh\necho 'bb-box: the command did not run: input ended after 100 of 40000 bytes.' >&2\nexit 1\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: input ended after 100 of 40000 bytes.",
  );
  const afterShortRead = await ssh.run(target, "echo fresh-5", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterShortRead.exitCode, 0);
  const fifthControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(fifthControl && fifthControl !== fourthControl, "a short read retires the shared connection");

  writeFileSync(overridePath, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) =>
      error instanceof SshError &&
      error.message === "The command did not run: the connection that sent it ended." &&
      !/staging exited with null/.test(error.message),
  );

  writeFileSync(overridePath, "#!/bin/sh\nexit 255\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, `: ${"x".repeat(40_000)}`, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) =>
      error instanceof SshError &&
      error.message === "The command did not run: the connection that sent it ended." &&
      !/staging exited with 255/.test(error.message),
  );
  await ssh.dispose();
});

test("Windows commands with stdinExact stay on the shared connection with stdin held open and report a missing-stdin error cleanly", async () => {
  const { ssh, log, dir, windows } = fakeSsh({ share: true });
  const host = "192.0.2.82";
  windows(host);
  const target = at(host);
  await ssh.answers(target, undefined, "windows");
  const initialControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(initialControl);

  const stateFile = join(dir, "exact-stdin-open");
  const exactReader = `node -e '
const fs = require("node:fs");
let got = 0;
let done = false;
process.stdin.on("data", (chunk) => {
  got += chunk.length;
  if (got >= 11 && !done) {
    done = true;
    setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(stateFile)}, "open:" + got);
      process.stdout.write("exact-ok\\n");
      process.exit(0);
    }, 150);
  }
});
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(stateFile)}, "eof:" + got);
  process.exit(0);
});
'`;
  const beforeExact = log().filter((entry) => !entry.control).length;
  const ranExact = await ssh.run(target, exactReader, { stdin: Buffer.from("exact-bytes"), stdinExact: true, timeoutMs: 5_000 }, "windows");
  assert.equal(ranExact.exitCode, 0);
  assert.equal(ranExact.stdout, "exact-ok\n");
  assert.equal(readFileSync(stateFile, "utf8"), "open:11");
  const exactEntry = log().filter((entry) => !entry.control)[beforeExact]!;
  assert.ok(exactEntry.args.includes(initialControl));
  assert.ok(!exactEntry.args.includes("ControlPath=none"));

  const beforeStreamExact = log().filter((entry) => !entry.control).length;
  const streamedChunks: string[] = [];
  const streamedExact = await ssh.stream(
    target,
    exactReader,
    { stdin: Buffer.from("exact-bytes"), stdinExact: true, timeoutMs: 5_000, onOutput: (chunk) => streamedChunks.push(Buffer.from(chunk).toString()) },
    "windows",
  );
  assert.equal(streamedExact.exitCode, 0);
  assert.equal(streamedChunks.join(""), "exact-ok\n");
  const streamExactEntry = log().filter((entry) => !entry.control)[beforeStreamExact]!;
  assert.ok(streamExactEntry.args.includes(initialControl));

  await assert.rejects(
    ssh.run(
      target,
      "echo 'bb-box: the command did not run: no input arrived within 30 s.' >&2; exit 1",
      { stdin: Buffer.from("exact-bytes"), stdinExact: true, timeoutMs: 5_000 },
      "windows",
    ),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: no input arrived within 30 s.",
  );
  const afterStall = await ssh.run(target, "echo recovered", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterStall.exitCode, 0);
  const nextControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(nextControl && nextControl !== initialControl);
  await ssh.dispose();
});

test("failed, refused, timed-out, killed or cancelled staged commands remove their staged script file", async () => {
  const { ssh, dir, windows } = fakeSsh({ share: true });
  const host = "192.0.2.83";
  windows(host);
  const target = at(host);
  await ssh.answers(target, undefined, "windows");
  const tmpDir = join(dir, "home", host, "tmp");
  const stagedFiles = () => (existsSync(tmpDir) ? readdirSync(tmpDir).filter((name) => /^bb-box-[0-9a-f]{16}\.ps1$/.test(name)) : []);
  const longScript = `: ${"x".repeat(40_000)}\necho ran`;

  mkdirSync(join(dir, "staged-refuse"), { recursive: true });
  writeFileSync(join(dir, "staged-refuse", host), "");
  const refused = await ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows");
  assert.equal(refused.exitCode, 255);
  assert.deepEqual(stagedFiles(), []);

  mkdirSync(join(dir, "stage-override"), { recursive: true });
  const overridePath = join(dir, "stage-override", host);
  writeFileSync(overridePath, "#!/bin/sh\nprintf 'secret-value' > \"tmp/$1\"\nsleep 10\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, longScript, { timeoutMs: 300 }, "windows"),
    (error: unknown) => error instanceof SshError && /timed out/.test(error.message),
  );
  assert.deepEqual(stagedFiles(), []);

  writeFileSync(overridePath, "#!/bin/sh\nprintf 'secret-value' > \"tmp/$1\"\nkill -9 $$\n", { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: the connection that sent it ended.",
  );
  assert.deepEqual(stagedFiles(), []);

  writeFileSync(overridePath, '#!/bin/sh\nhead -c "$2" > "tmp/$1"\nexit 255\n', { mode: 0o755 });
  await assert.rejects(
    ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows"),
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: the connection that sent it ended.",
  );
  assert.deepEqual(stagedFiles(), []);

  const flagPath = join(dir, "stage-written");
  writeFileSync(overridePath, `#!/bin/sh\nprintf 'secret-value' > "tmp/$1"\n: > '${flagPath}'\nsleep 10\n`, { mode: 0o755 });
  const controller = new AbortController();
  const cancelled = ssh.run(target, longScript, { timeoutMs: 5_000, signal: controller.signal }, "windows");
  const deadline = Date.now() + 3_000;
  while (!existsSync(flagPath) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(existsSync(flagPath));
  controller.abort(new Error("cancelled"));
  await assert.rejects(cancelled, /cancelled/);
  assert.deepEqual(stagedFiles(), []);

  rmSync(overridePath);
  mkdirSync(join(dir, "staged-override"), { recursive: true });
  const stagedOverridePath = join(dir, "staged-override", host);

  writeFileSync(stagedOverridePath, "#!/bin/sh\nsleep 10\n", { mode: 0o755 });
  const stepTimedOut = await ssh.run(target, longScript, { timeoutMs: 250 }, "windows");
  assert.equal(stepTimedOut.timedOut, true);
  assert.deepEqual(stagedFiles(), []);

  const streamTimedOut = await ssh.stream(target, longScript, { timeoutMs: 250, onOutput: () => {} }, "windows");
  assert.equal(streamTimedOut.timedOut, true);
  assert.deepEqual(stagedFiles(), []);

  writeFileSync(stagedOverridePath, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
  const stepKilled = await ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows");
  assert.equal(stepKilled.exitCode, null);
  assert.deepEqual(stagedFiles(), []);

  const streamKilled = await ssh.stream(target, longScript, { timeoutMs: 5_000, onOutput: () => {} }, "windows");
  assert.equal(streamKilled.exitCode, null);
  assert.deepEqual(stagedFiles(), []);

  rmSync(stagedOverridePath);
  await ssh.dispose();
});

test("burst staged removals coalesce, retry on transient failure without retiring the shared connection, and tombstone marks clean whichever arrives first", async (t) => {
  const { ssh, log, dir, windows } = fakeSsh({ share: true });
  const host = "192.0.2.84";
  windows(host);
  const target = at(host);
  await ssh.answers(target, undefined, "windows");
  const initialControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.ok(initialControl);
  const tmpDir = join(dir, "home", host, "tmp");
  const stagedFiles = () => (existsSync(tmpDir) ? readdirSync(tmpDir).filter((name) => /^bb-box-[0-9a-f]{16}\.ps1$/.test(name)) : []);
  const longScript = `: ${"x".repeat(40_000)}\necho ran`;

  mkdirSync(join(dir, "remove-override"), { recursive: true });
  const failOnceFlag = join(dir, "remove-fail-once");
  writeFileSync(failOnceFlag, "");
  writeFileSync(
    join(dir, "remove-override", host),
    `#!/bin/sh\nif [ -f '${failOnceFlag}' ]; then rm -f '${failOnceFlag}'; exit 255; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  mkdirSync(join(dir, "staged-override"), { recursive: true });
  writeFileSync(join(dir, "staged-override", host), "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });

  const beforeBurst = log().filter((entry) => !entry.control).length;
  await Promise.all(Array.from({ length: 4 }, () => ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows")));
  assert.deepEqual(stagedFiles(), []);
  const burstRemovals = log()
    .filter((entry) => !entry.control)
    .slice(beforeBurst)
    .filter((entry) => entry.command.includes("foreach($n in @("));
  assert.ok(burstRemovals.length >= 2, "retried after transient exit 255");
  assert.ok(burstRemovals.length <= 4, `expected coalesced removals, saw ${burstRemovals.length}`);

  rmSync(join(dir, "staged-override", host));
  const afterRetry = await ssh.run(target, "echo still-shared", { timeoutMs: 5_000 }, "windows");
  assert.equal(afterRetry.exitCode, 0);
  const afterControl = log().filter((entry) => !entry.control).at(-1)!.args.find((arg) => arg.startsWith("ControlPath="));
  assert.equal(afterControl, initialControl);
  await ssh.dispose();

  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
  if (pwsh.error || pwsh.status !== 0) return t.skip("pwsh is not installed");

  const temp = tempDir("stage-tombstone");
  const removeFirstName = stagedName();
  const keepName = stagedName();
  const payload = Buffer.from("Write-Output 'secret-body'\n", "utf8");
  const r1 = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", removeStagedCommand(removeFirstName)], {
    env: { ...process.env, TMPDIR: temp },
    encoding: "utf8",
  });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(existsSync(join(temp, `${removeFirstName}.gone`)), true);

  const s1 = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", stageCommand(removeFirstName, payload.length)], {
    env: { ...process.env, TMPDIR: temp },
    input: payload,
    encoding: "utf8",
  });
  assert.equal(s1.status, 0, s1.stderr);
  assert.equal(existsSync(join(temp, removeFirstName)), false);
  assert.equal(existsSync(join(temp, `${removeFirstName}.gone`)), false);

  const sKeep = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", stageCommand(keepName, payload.length)], {
    env: { ...process.env, TMPDIR: temp },
    input: payload,
    encoding: "utf8",
  });
  assert.equal(sKeep.status, 0, sKeep.stderr);
  assert.equal(existsSync(join(temp, keepName)), true);

  const oldMark = join(temp, "bb-box-0123456789abcdef.ps1.gone");
  const freshMark = join(temp, "bb-box-fedcba9876543210.ps1.gone");
  const nonMatch = join(temp, "bb-box-0123456789abcdef.ps1.bak");
  writeFileSync(oldMark, "");
  writeFileSync(freshMark, "");
  writeFileSync(nonMatch, "");
  const backdate = spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$old=[DateTime]::UtcNow.AddMinutes(-15);(Get-Item -LiteralPath '${oldMark}').LastWriteTimeUtc=$old;(Get-Item -LiteralPath '${nonMatch}').LastWriteTimeUtc=$old`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(backdate.status, 0, backdate.stderr);

  const pruneTrigger = stagedName();
  const sPrune = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", stageCommand(pruneTrigger, payload.length)], {
    env: { ...process.env, TMPDIR: temp },
    input: payload,
    encoding: "utf8",
  });
  assert.equal(sPrune.status, 0, sPrune.stderr);
  assert.equal(existsSync(oldMark), false);
  assert.equal(existsSync(freshMark), true);
  assert.equal(existsSync(nonMatch), true);
  assert.equal(existsSync(join(temp, keepName)), true);
});

test("a staged command ending after ssh.forget does not reopen SSH or leave a control socket, while a new command after restart still cleans up", async () => {
  for (const ending of ["exit 255", "kill -9 $$"]) {
    const { ssh, log, dir, windows } = fakeSsh({ share: true });
    const host = ending === "exit 255" ? "192.0.2.85" : "192.0.2.86";
    windows(host);
    const target = at(host);
    await ssh.answers(target, undefined, "windows");

    const flagPath = join(dir, "release-staged");
    mkdirSync(join(dir, "staged-override"), { recursive: true });
    const stagedOverride = join(dir, "staged-override", host);
    writeFileSync(
      stagedOverride,
      `#!/bin/sh\nwhile [ ! -f '${flagPath}' ]; do sleep 0.02; done\n${ending}\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(dir, "remove-override"), { recursive: true });
    const removeOverride = join(dir, "remove-override", host);
    writeFileSync(removeOverride, "#!/bin/sh\nexit 255\n", { mode: 0o755 });

    const longScript = `: ${"x".repeat(40_000)}\necho ran`;
    const inflight = ssh.run(target, longScript, { timeoutMs: 10_000 }, "windows");
    const deadline = Date.now() + 5_000;
    while (!log().some((entry) => entry.command.includes("ReadAllText")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(log().some((entry) => entry.command.includes("ReadAllText")));

    await ssh.forget(target);
    const afterForgetOffset = log().length;
    writeFileSync(flagPath, "");
    const result = await inflight;
    assert.equal(result.exitCode, ending === "exit 255" ? 255 : null);
    await new Promise((resolve) => setTimeout(resolve, 3_200));

    assert.deepEqual(log().slice(afterForgetOffset), []);
    const sharedDir = join(dir, "shared");
    const sockets = existsSync(sharedDir) ? readdirSync(sharedDir) : [];
    assert.deepEqual(sockets, []);

    const tmpDir = join(dir, "home", host, "tmp");
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(removeOverride);
    writeFileSync(stagedOverride, "#!/bin/sh\nexit 255\n", { mode: 0o755 });
    const restarted = await ssh.run(target, longScript, { timeoutMs: 5_000 }, "windows");
    assert.equal(restarted.exitCode, 255);
    const leftover = existsSync(tmpDir) ? readdirSync(tmpDir).filter((name) => /^bb-box-[0-9a-f]{16}\.ps1$/.test(name)) : [];
    assert.deepEqual(leftover, []);
    await ssh.dispose();
  }
});

test("a late direct staging that succeeds after ssh.forget does not open a master or run the second step", async () => {
  const { ssh, log, dir, windows } = fakeSsh({ share: true });
  const host = "192.0.2.87";
  windows(host);
  const target = at(host);
  await ssh.answers(target, undefined, "windows");

  const holdFlag = join(dir, "hold-eight");
  const eightRuns = Array.from({ length: 8 }, () =>
    ssh.run(target, `while [ ! -f '${holdFlag}' ]; do sleep 0.02; done`, { timeoutMs: 10_000 }, "windows"),
  );
  const deadline1 = Date.now() + 5_000;
  while (
    log().filter((entry) => !entry.control && entry.args.some((arg) => arg.startsWith("ControlPath="))).length < 9 &&
    Date.now() < deadline1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(log().filter((entry) => !entry.control && entry.args.some((arg) => arg.startsWith("ControlPath="))).length >= 9);

  const stageReady = join(dir, "stage-ready");
  const stageRelease = join(dir, "stage-release");
  mkdirSync(join(dir, "stage-override"), { recursive: true });
  writeFileSync(
    join(dir, "stage-override", host),
    `#!/bin/sh\nhead -c "$2" > "tmp/$1"\n: > '${stageReady}'\nwhile [ ! -f '${stageRelease}' ]; do sleep 0.02; done\nexit 0\n`,
    { mode: 0o755 },
  );

  const ninthScript = `: ${"x".repeat(40_000)}\ntouch ran`;
  const ninth = ssh.run(target, ninthScript, { timeoutMs: 10_000 }, "windows");
  const deadline2 = Date.now() + 5_000;
  while (!existsSync(stageReady) && Date.now() < deadline2) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(stageReady), true);
  const stageEntry = log().filter((entry) => !entry.control).at(-1)!;
  assert.equal(stageEntry.args.some((arg) => arg.startsWith("ControlPath=")), false);

  await ssh.forget(target);
  const sharedDir = join(dir, "shared");
  assert.deepEqual(readdirSync(sharedDir), []);
  const afterForgetOffset = log().length;

  writeFileSync(stageRelease, "");
  await assert.rejects(
    ninth,
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: the connection that sent it ended.",
  );
  writeFileSync(holdFlag, "");
  await Promise.allSettled(eightRuns);
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.deepEqual(log().slice(afterForgetOffset), []);
  assert.equal(existsSync(join(dir, "home", host, "ran")), false);
  assert.deepEqual(readdirSync(sharedDir), []);

  rmSync(join(dir, "stage-override", host));
  const afterRestart = await ssh.run(target, `: ${"x".repeat(40_000)}\necho restarted-ok`, { timeoutMs: 5_000 }, "windows");
  assert.equal(afterRestart.exitCode, 0);
  assert.equal(afterRestart.stdout, "restarted-ok\n");
  await ssh.dispose();
});

test("a staged command waiting for a replacement master does not start after ssh.forget", async () => {
  const { ssh, log, dir, home, windows, holdShare } = fakeSsh({ share: true });
  const host = "192.0.2.88";
  windows(host);
  const target = at(host);
  await ssh.answers(target, undefined, "windows");

  mkdirSync(join(dir, "stage-override"), { recursive: true });
  writeFileSync(
    join(dir, "stage-override", host),
    '#!/bin/sh\nhead -c "$2" > "tmp/$1"\ntouch ready\nwhile [ ! -f go ]; do sleep 0.02; done\nexit 0\n',
    { mode: 0o755 },
  );

  const script = `: ${"x".repeat(40_000)}\ntouch ran`;
  const run = ssh.run(target, script, { timeoutMs: 30_000 }, "windows");
  const hostHome = home(host);
  const readyDeadline = Date.now() + 5_000;
  while (!existsSync(join(hostHome, "ready")) && Date.now() < readyDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(join(hostHome, "ready")), true);

  const retired = await ssh.run(target, "exit 255", { timeoutMs: 5_000 }, "windows");
  assert.equal(retired.exitCode, 255);
  const releaseHold = holdShare(host);
  writeFileSync(join(hostHome, "go"), "");

  const masterDeadline = Date.now() + 5_000;
  while (log().filter((entry) => entry.control === "master").length < 2 && Date.now() < masterDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(log().filter((entry) => entry.control === "master").length >= 2);

  await ssh.forget(target);
  const sharedDir = join(dir, "shared");
  assert.deepEqual(readdirSync(sharedDir), []);
  const afterForgetOffset = log().length;

  releaseHold();
  await assert.rejects(
    run,
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: the connection that sent it ended.",
  );
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.deepEqual(log().slice(afterForgetOffset), []);
  assert.equal(existsSync(join(hostHome, "ran")), false);
  assert.deepEqual(readdirSync(sharedDir), []);

  const stageHost = "192.0.2.89";
  windows(stageHost);
  const stageTarget = at(stageHost);
  const releaseFirstHold = holdShare(stageHost);
  const beforeFirstStage = log().length;
  const firstStage = ssh.run(stageTarget, script, { timeoutMs: 300 }, "windows");
  const firstMasterDeadline = Date.now() + 2_000;
  while (
    log().slice(beforeFirstStage).filter((entry) => entry.control === "master").length < 1 &&
    Date.now() < firstMasterDeadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const forgetFirst = ssh.forget(stageTarget);
  await assert.rejects(
    firstStage,
    (error: unknown) => error instanceof SshError && error.message === "The command did not run: the connection that sent it ended.",
  );
  releaseFirstHold();
  await forgetFirst;
  assert.deepEqual(
    log().slice(beforeFirstStage).filter((entry) => !entry.control && entry.target === `box@${stageHost}`),
    [],
  );
  await ssh.dispose();
});

test("a staged command whose final flush or close fails deletes the partial file and exits non-zero before pruning", async (t) => {
  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
  if (pwsh.error || pwsh.status !== 0) return t.skip("pwsh is not installed");
  const prlimit = spawnSync("prlimit", ["--version"], { encoding: "utf8" });
  if (prlimit.error || prlimit.status !== 0) return t.skip("prlimit is not installed");

  const dir = tempDir("stage-flush-quota");
  const sample = join(dir, "sample.txt");
  writeFileSync(sample, "previous");
  const name = stagedName();
  const stagedPath = join(dir, name);
  const basePrefix = "Clear-Content -LiteralPath (Join-Path ([IO.Path]::GetTempPath()) 'sample.txt');Write-Output first;";
  const prefix = basePrefix + " ".repeat(24_576 - basePrefix.length);
  const suffix = scriptText("Add-Content -LiteralPath (Join-Path ([IO.Path]::GetTempPath()) 'sample.txt') -Value replacement;Write-Output second;exit 7");
  const fullBytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix);
  const cmd = stageCommand(name, fullBytes);

  const child = spawn("sh", ["-c", 'trap "" XFSZ; exec pwsh -NoProfile -NonInteractive -Command "$1"', "_", cmd], {
    env: { ...process.env, TMPDIR: dir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.stdin.write(prefix);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(stagedPath) && statSync(stagedPath).size >= 24_576) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(statSync(stagedPath).size, 24_576);
  const limited = spawnSync("prlimit", [`--pid=${child.pid}`, "--fsize=24576:24576"], { encoding: "utf8" });
  assert.equal(limited.status, 0, limited.stderr);
  child.stdin.write(suffix);
  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
  });
  child.stdin.destroy();

  assert.equal(exitCode, 1);
  assert.match(stderr, /bb-box: the command did not run: .+/);
  assert.equal(existsSync(stagedPath), false);
  assert.equal(readFileSync(sample, "utf8"), "previous");
});

test("a failed Windows file write on a read-only destination exits non-zero without deleting the existing file", (t) => {
  const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
  if (pwsh.error || pwsh.status !== 0) return t.skip("pwsh is not installed");
  if (process.getuid?.() === 0) return t.skip("running as root");

  for (const build of [writeFileSummedScript, writeFileScript]) {
    const dir = tempDir("readonly-dest");
    const sample = join(dir, "sample.txt");
    writeFileSync(sample, "previous", { mode: 0o444 });
    const run = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", build(sample, 3)], {
      input: Buffer.from("new"),
      encoding: "utf8",
    });
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    assert.equal(existsSync(sample), true);
    assert.equal(readFileSync(sample, "utf8"), "previous");
  }
});
