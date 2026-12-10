import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { APT_SNAPSHOT, PIN_FILES, readPins, type FollowedPin } from "../src/backends/pin-files.ts";
import { SignatureError, type FetchText, type Verify } from "../src/backends/versions.ts";
import { CHROME_ARCHITECTURES_DISAGREE, githubTokenFrom, pinsCommand, refreshPins } from "../scripts/pins.ts";
import { tempDir } from "./helpers.ts";

const SETUP = fileURLToPath(new URL("../setup/", import.meta.url));
const PINNED_SNAPSHOT = readFileSync(join(SETUP, APT_SNAPSHOT), "utf8").trim();
const NOW = Date.parse(PINNED_SNAPSHOT.replace(/^(\d{4})(\d{2})(\d{2})T.*$/, "$1-$2-$3T04:00:00Z")) + 4 * 24 * 60 * 60_000;
const SNAPSHOT_NOW = `${new Date(NOW).toISOString().slice(0, 10).replaceAll("-", "")}T000000Z`;
const NEXT = "99.0.1";
const CHROME_NEXT = "999.0.0.1-1";
const PATHS = [...PIN_FILES.map((file) => file.path), APT_SNAPSHOT];
const CURRENT = await readPins(SETUP);

const trusting: Verify = async (_signer, signed) => new TextDecoder().decode(signed);
const noWait = async () => {};
const digestOf = (asset: string) => createHash("sha256").update(asset).digest("hex");
const claudeBase = (url: string, version: string) => url.slice(0, url.indexOf(`/${version}/`));
const claudePlatform = (url: string, version: string) => url.slice(url.indexOf(`/${version}/`) + version.length + 2).split("/")[0]!;
const githubRelease = (url: string) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url)!;
const npmPackage = (url: string) => /^https:\/\/registry\.npmjs\.org\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+\.tgz$/.exec(url)?.[1];
const integrityOf = (body: string) => `sha512-${createHash("sha512").update(body).digest("base64")}`;
const DEB_ARCH: Record<string, string> = { x86_64: "amd64", arm64: "arm64" };

function expected(pin: FollowedPin): { version: string; url: string; sha256: string } {
  if (pin.name === "chrome") {
    const file = `google-chrome-stable_${CHROME_NEXT}_${DEB_ARCH[pin.arch]}.deb`;
    return { version: CHROME_NEXT, url: `https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/${file}`, sha256: digestOf(file) };
  }
  const url = pin.url.replaceAll(pin.version, NEXT);
  return { version: NEXT, url, sha256: digestOf(pin.name === "claude-code" ? claudePlatform(pin.url, pin.version) : url.split("/").at(-1)!) };
}

function upstream(options: { latest?: string; without?: string; chromeArm64?: string; tamperedTarball?: boolean } = {}): FetchText {
  const latest = options.latest ?? NEXT;
  const answers = new Map<string, string>();
  const claude = CURRENT.filter((pin) => pin.name === "claude-code");
  const base = claudeBase(claude[0]!.url, claude[0]!.version);
  answers.set(`${base}/latest`, `${latest}\n`);
  answers.set(`${base}/${latest}/manifest.json`, JSON.stringify({ version: latest, platforms: Object.fromEntries(claude.map((pin) => [claudePlatform(pin.url, pin.version), { checksum: digestOf(claudePlatform(pin.url, pin.version)) }])) }));
  answers.set(`${base}/${latest}/manifest.json.sig`, "a detached signature");
  const releases = new Map<string, { tag: string; assets: string[] }>();
  for (const pin of CURRENT.filter((one) => npmPackage(one.url))) {
    const name = npmPackage(pin.url)!;
    const tarball = pin.url.replaceAll(pin.version, latest);
    const body = tarball.split("/").at(-1)!;
    answers.set(`https://registry.npmjs.org/${name}/latest`, JSON.stringify({ name, version: latest, dist: { tarball, integrity: integrityOf(body) } }));
    answers.set(tarball, options.tamperedTarball ? `${body} with a byte changed` : body);
  }
  for (const pin of CURRENT.filter((one) => one.name !== "claude-code" && one.name !== "chrome" && !npmPackage(one.url))) {
    const [, repo, tag, asset] = githubRelease(pin.url) as unknown as [string, string, string, string];
    const release = releases.get(repo) ?? { tag: tag.replace(pin.version, latest), assets: [] };
    const name = asset.replaceAll(pin.version, latest);
    if (name !== options.without) release.assets.push(name);
    releases.set(repo, release);
  }
  for (const [repo, release] of releases) {
    answers.set(`https://api.github.com/repos/${repo}/releases/latest`, JSON.stringify({ tag_name: release.tag, draft: false, prerelease: false, assets: [...new Set(release.assets)].map((name) => ({ name, digest: `sha256:${digestOf(name)}` })) }));
  }
  const chrome = options.latest ? "1.0.0.0-1" : CHROME_NEXT;
  const index = (arch: string) => {
    const version = arch === "arm64" ? (options.chromeArm64 ?? chrome) : chrome;
    const file = `google-chrome-stable_${version}_${arch}.deb`;
    return `Package: google-chrome-stable\nVersion: ${version}\nArchitecture: ${arch}\nFilename: pool/main/g/google-chrome-stable/${file}\nSHA256: ${digestOf(file)}\n`;
  };
  for (const arch of ["amd64", "arm64"]) answers.set(`https://dl.google.com/linux/chrome/deb/dists/stable/main/binary-${arch}/Packages`, index(arch));
  answers.set(
    "https://dl.google.com/linux/chrome/deb/dists/stable/InRelease",
    `Origin: Google LLC\nSHA256:\n${["amd64", "arm64"].map((arch) => ` ${createHash("sha256").update(index(arch)).digest("hex")} ${index(arch).length} main/binary-${arch}/Packages`).join("\n")}\n`,
  );
  return async (url) => {
    const body = answers.get(url);
    if (body === undefined) return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer };
  };
}

function copyOfPins(): string {
  const setup = join(tempDir("pins"), "setup");
  for (const path of PATHS) {
    mkdirSync(dirname(join(setup, path)), { recursive: true });
    cpSync(join(SETUP, path), join(setup, path));
  }
  return setup;
}

const read = (setup: string) => Object.fromEntries(PATHS.map((path) => [path, readFileSync(join(setup, path), "utf8")]));
const FOLLOWED_LINE = /^(CLAUDE|CODEX|PI|GH)_(VERSION|SHA256)=|^chrome\t|"(version|url|sha256|source|resolvedAt|aptSnapshot)":/;
const unfollowed = (text: string) => text.split("\n").filter((line) => !FOLLOWED_LINE.test(line.trim()));

test("every file that pins Claude Code, Codex, pi, gh or Chrome, for each family and architecture, pins one version of each", () => {
  const families = new Set(CURRENT.map((pin) => `${pin.name} ${pin.family} ${pin.arch}`));
  for (const name of ["claude-code", "codex", "pi"]) for (const at of ["linux x86_64", "linux arm64", "windows x86_64", "windows arm64", "macos arm64"]) assert.ok(families.has(`${name} ${at}`), `${name} on ${at}`);
  for (const at of ["linux x86_64", "linux arm64", "windows x86_64", "windows arm64"]) assert.ok(families.has(`gh ${at}`), `gh on ${at}`);
  for (const at of ["linux x86_64", "linux arm64"]) assert.ok(families.has(`chrome ${at}`), `chrome on ${at}`);
  for (const name of new Set(CURRENT.map((pin) => pin.name))) {
    const versions = new Set(CURRENT.filter((pin) => pin.name === name).map((pin) => pin.version));
    assert.equal(versions.size, 1, `${name}: ${[...versions].join(", ")}`);
  }
  for (const pin of CURRENT) assert.match(pin.sha256, /^[0-9a-fA-F]{64}$/, `${pin.path} ${pin.name} ${pin.arch}`);
});

test("npm run pins rewrites each pin file to upstream's latest, with the SHA-256 published for each family's asset, and a second run changes nothing", async () => {
  const setup = copyOfPins();
  const before = read(setup);
  const run = await refreshPins(setup, { fetch: upstream(), verify: trusting, wait: noWait, now: NOW });
  assert.deepEqual([...run.changed].sort(), [...PATHS].sort(), "every pin file");
  assert.deepEqual(run.kept, []);

  const after = await readPins(setup);
  assert.equal(after.length, CURRENT.length);
  for (const pin of after) {
    const was = CURRENT.find((one) => one.path === pin.path && one.name === pin.name && one.arch === pin.arch)!;
    const want = expected(was);
    assert.deepEqual([pin.version, pin.url, pin.sha256.toLowerCase()], [want.version, want.url, want.sha256], `${pin.path} ${pin.name} ${pin.arch}`);
    assert.equal(pin.sha256 === pin.sha256.toUpperCase(), was.sha256 === was.sha256.toUpperCase(), `${pin.path} keeps its SHA-256s' case`);
  }
  const text = read(setup);
  assert.equal(text[APT_SNAPSHOT], `${SNAPSHOT_NOW}\n`);
  assert.equal((JSON.parse(text["proxmox-lxc/template/pins.json"]!) as { aptSnapshot: string }).aptSnapshot, SNAPSHOT_NOW);
  for (const path of PATHS.filter((one) => one !== APT_SNAPSHOT)) assert.deepEqual(unfollowed(text[path]!), unfollowed(before[path]!), `${path}: only the followed pins change`);

  const again = await refreshPins(setup, { fetch: upstream(), verify: trusting, wait: noWait, now: NOW + 60_000 });
  assert.deepEqual(again.changed, []);
  assert.deepEqual(read(setup), text);
});

test("npm run pins never writes a version older than a pin", async () => {
  const setup = copyOfPins();
  const before = read(setup);
  const run = await refreshPins(setup, { fetch: upstream({ latest: "0.0.1" }), verify: trusting, wait: noWait, now: Date.parse("2026-01-01T04:00:00Z") });
  assert.deepEqual(run.changed, []);
  assert.deepEqual(run.kept, []);
  assert.deepEqual(read(setup), before);
});

test("a tool whose upstream lacks one family's asset keeps its pin everywhere, so the files still agree, and the run says so", async () => {
  const setup = copyOfPins();
  const codex = CURRENT.find((pin) => pin.name === "codex" && pin.family === "windows" && pin.arch === "arm64")!;
  const missing = githubRelease(codex.url)[3]!.replaceAll(codex.version, NEXT);
  const run = await refreshPins(setup, { fetch: upstream({ without: missing }), verify: trusting, wait: noWait, now: NOW });
  const after = await readPins(setup);
  assert.deepEqual([...new Set(after.filter((pin) => pin.name === "codex").map((pin) => pin.version))], [codex.version], "codex stays at its pin in every file");
  assert.deepEqual([...new Set(after.filter((pin) => pin.name === "pi").map((pin) => pin.version))], [NEXT], "the others move");
  assert.equal(run.kept.length, 1);
  assert.match(run.kept[0]!, new RegExp(`^codex stays at ${codex.version.replaceAll(".", "\\.")} in 7 places: upstream could not be read: .*has no asset ${missing.replaceAll(".", "\\.")} with a SHA-256\\.$`));
});

test("pi moves to npm's tarball in every file, with its SHA-256 and npm's SHA-512 integrity in the Linux pins' source, and keeps where it installs (111)", async () => {
  const setup = copyOfPins();
  const run = await refreshPins(setup, { fetch: upstream(), verify: trusting, wait: noWait, now: NOW });
  assert.deepEqual(run.kept, []);
  const pis = (await readPins(setup)).filter((pin) => pin.name === "pi");
  assert.deepEqual(new Set(pis.map((pin) => pin.family)), new Set(["linux", "windows", "macos"]));
  const tarball = `https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${NEXT}.tgz`;
  for (const pin of pis) assert.deepEqual([pin.url, pin.sha256.toLowerCase()], [tarball, digestOf(tarball.split("/").at(-1)!)], `${pin.path} ${pin.arch}`);
  const linux = (JSON.parse(readFileSync(join(setup, "proxmox-lxc/template/pins.json"), "utf8")) as { tools: { name: string; source?: string; home?: string }[] }).tools.filter((tool) => tool.name === "pi");
  for (const tool of linux) {
    assert.equal(tool.source, `npm registry integrity ${integrityOf(tarball.split("/").at(-1)!)} of @earendil-works/pi-coding-agent ${NEXT}`);
    assert.equal(tool.home, "npm-global");
  }
});

test("pi keeps its pin in every file when npm's tarball does not match the SHA-512 integrity npm gives for it, and the others move", async () => {
  const setup = copyOfPins();
  const pi = CURRENT.find((pin) => pin.name === "pi")!;
  const run = await refreshPins(setup, { fetch: upstream({ tamperedTarball: true }), verify: trusting, wait: noWait, now: NOW });
  const after = await readPins(setup);
  assert.deepEqual([...new Set(after.filter((pin) => pin.name === "pi").map((pin) => pin.version))], [pi.version]);
  assert.deepEqual([...new Set(after.filter((pin) => pin.name === "codex").map((pin) => pin.version))], [NEXT], "the others move");
  assert.equal(run.kept.length, 1);
  assert.match(run.kept[0]!, new RegExp(`^pi stays at ${pi.version.replaceAll(".", "\\.")} in 7 places: upstream could not be read: .*pi-coding-agent-${NEXT.replaceAll(".", "\\.")}\\.tgz does not match npm's integrity for it\\.$`));
});

test("a run in which no tool moved leaves the apt snapshot and every pin file as they are", async () => {
  const setup = copyOfPins();
  const before = read(setup);
  const run = await refreshPins(setup, { fetch: upstream({ latest: "0.0.1" }), verify: trusting, wait: noWait, now: NOW + 30 * 24 * 60 * 60_000 });
  assert.deepEqual(run.changed, []);
  assert.deepEqual(run.moved, []);
  assert.deepEqual(read(setup), before);
  assert.equal(run.lines.at(-1), `apt snapshot ${PINNED_SNAPSHOT}: as pinned, as no tool moved.`);
});

test("Chrome keeps its pin in every file when Google's amd64 and arm64 indexes give different versions, and the run fails", async () => {
  const setup = copyOfPins();
  const chrome = CURRENT.find((pin) => pin.name === "chrome")!;
  const lines: string[] = [];
  const code = await pinsCommand({ setup, follow: { fetch: upstream({ chromeArm64: "998.0.0.1-1" }), verify: trusting, wait: noWait, now: NOW }, out: (line) => void lines.push(line), err: () => {} });
  assert.equal(code, 1);
  const after = await readPins(setup);
  assert.deepEqual([...new Set(after.filter((pin) => pin.name === "chrome").map((pin) => pin.version))], [chrome.version]);
  assert.deepEqual([...new Set(after.filter((pin) => pin.name === "codex").map((pin) => pin.version))], [NEXT], "the others move");
  assert.ok(lines.includes(`chrome stays at ${chrome.version} in 3 places: ${CHROME_ARCHITECTURES_DISAGREE}.`), lines.join("\n"));
});

test("npm run pins exits 1 when a tool keeps its pin because upstream could not be read or did not verify, and 0 when every tool moved or had nothing newer", async () => {
  const quiet = { out: () => {}, err: () => {} };
  const codex = CURRENT.find((pin) => pin.name === "codex" && pin.family === "windows" && pin.arch === "arm64")!;
  const missing = githubRelease(codex.url)[3]!.replaceAll(codex.version, NEXT);
  assert.equal(await pinsCommand({ setup: copyOfPins(), follow: { fetch: upstream({ without: missing }), verify: trusting, wait: noWait, now: NOW }, ...quiet }), 1, "upstream lacks an asset");
  const refusing: Verify = async () => {
    throw new SignatureError("it is not signed by the pinned key");
  };
  assert.equal(await pinsCommand({ setup: copyOfPins(), follow: { fetch: upstream(), verify: refusing, wait: noWait, now: NOW }, ...quiet }), 1, "a signature did not verify");
  assert.equal(await pinsCommand({ setup: copyOfPins(), follow: { fetch: upstream({ tamperedTarball: true }), verify: trusting, wait: noWait, now: NOW }, ...quiet }), 1, "npm's tarball does not match its integrity");
  assert.equal(await pinsCommand({ setup: copyOfPins(), follow: { fetch: upstream(), verify: trusting, wait: noWait, now: NOW }, ...quiet }), 0, "every tool moved");
  assert.equal(await pinsCommand({ setup: copyOfPins(), follow: { fetch: upstream({ latest: "0.0.1" }), verify: trusting, wait: noWait, now: NOW }, ...quiet }), 0, "nothing newer");
});

test("npm run pins signs in to GitHub with GITHUB_TOKEN or GH_TOKEN, and without either asks for no sign-in", () => {
  assert.deepEqual(githubTokenFrom({ GITHUB_TOKEN: "token-a", GH_TOKEN: "token-b" }), { githubToken: "token-a" });
  assert.deepEqual(githubTokenFrom({ GH_TOKEN: "token-b" }), { githubToken: "token-b" });
  assert.deepEqual(githubTokenFrom({ GITHUB_TOKEN: "" }), {});
});
