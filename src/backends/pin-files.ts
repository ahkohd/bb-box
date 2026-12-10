import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromeVersion, FOLLOWED, type ToolPin } from "./versions.ts";

export type PinFamily = "linux" | "windows" | "macos";
export type PinArch = "x86_64" | "arm64";

export interface FollowedPin {
  readonly path: string;
  readonly family: PinFamily;
  readonly name: string;
  readonly arch: PinArch;
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly entry: ToolPin;
}

export interface PinMove {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly pin: ToolPin;
}

export interface PinChanges {
  readonly moves: ReadonlyMap<string, PinMove>;
  readonly aptSnapshot: string;
  readonly resolvedAt: string;
}

export interface PinFile {
  readonly path: string;
  read(text: string): FollowedPin[];
  write(text: string, changes: PinChanges): string;
}

export const LINUX_PINS = "proxmox-lxc/template/pins.json";
export const DESKTOP_PINS = "proxmox-lxc/template/desktop-pins.tsv";
export const APT_SNAPSHOT = "proxmox-lxc/template/apt-snapshot";
export const WINDOWS_PINS = "windows/pins.json";
export const MAC_SETUP = "ssh-pool/setup-mac.sh";

const FOLLOWED_TOOLS: readonly string[] = FOLLOWED.filter((name) => name !== "chrome");
const SHELL_PREFIX: Readonly<Record<string, string>> = { "claude-code": "CLAUDE", codex: "CODEX", pi: "PI", gh: "GH" };
const ARCHES: readonly string[] = ["x86_64", "arm64"];

export const pinKey = (pin: Pick<FollowedPin, "path" | "name" | "arch">): string => `${pin.path} ${pin.name} ${pin.arch}`;

function sameCase(old: string, next: string): string {
  return old === old.toUpperCase() ? next.toUpperCase() : next.toLowerCase();
}

function archOf(path: string, value: unknown): PinArch {
  if (typeof value !== "string" || !ARCHES.includes(value)) throw new Error(`${path} has a pin for architecture ${String(value)}, not x86_64 or arm64`);
  return value as PinArch;
}

function withKeysOf(old: ToolPin, next: ToolPin): ToolPin {
  return Object.fromEntries(Object.keys(old).map((key) => [key, key === "sha256" ? sameCase(old.sha256, next.sha256) : next[key]])) as ToolPin;
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

interface ChromeProfile {
  version: string;
  url: string;
  sha256: string;
  [key: string]: unknown;
}

interface PinsDocument {
  tools: ToolPin[];
  aptSnapshot?: string;
  resolvedAt?: string;
  profiles?: Record<string, { chrome?: ChromeProfile }>;
  [key: string]: unknown;
}

const PROFILE_WITH_CHROME = "desktop-qemu";

function toolPins(path: string, family: PinFamily, document: PinsDocument): FollowedPin[] {
  return document.tools
    .filter((tool) => FOLLOWED_TOOLS.includes(tool.name))
    .map((tool) => ({ path, family, name: tool.name, arch: archOf(path, tool.arch), version: tool.version, url: tool.url, sha256: tool.sha256, entry: tool }));
}

function movedTools(path: string, document: PinsDocument, moves: ReadonlyMap<string, PinMove>): ToolPin[] {
  return document.tools.map((tool) => {
    const move = moves.get(pinKey({ path, name: tool.name, arch: tool.arch as PinArch }));
    return move ? withKeysOf(tool, move.pin) : tool;
  });
}

const linuxPins: PinFile = {
  path: LINUX_PINS,
  read(text) {
    const document = JSON.parse(text) as PinsDocument;
    const chrome = document.profiles?.[PROFILE_WITH_CHROME]?.chrome;
    const profile: FollowedPin[] = chrome
      ? [{ path: LINUX_PINS, family: "linux", name: "chrome", arch: "x86_64", version: chrome.version, url: chrome.url, sha256: chrome.sha256, entry: { name: "chrome", arch: "x86_64", version: chrome.version, url: chrome.url, sha256: chrome.sha256 } }]
      : [];
    return [...toolPins(LINUX_PINS, "linux", document), ...profile];
  },
  write(text, changes) {
    const document = JSON.parse(text) as PinsDocument;
    const next: PinsDocument = { ...document, aptSnapshot: changes.aptSnapshot, tools: movedTools(LINUX_PINS, document, changes.moves) };
    const chrome = document.profiles?.[PROFILE_WITH_CHROME]?.chrome;
    const move = changes.moves.get(pinKey({ path: LINUX_PINS, name: "chrome", arch: "x86_64" }));
    if (chrome && move) next.profiles = { ...document.profiles, [PROFILE_WITH_CHROME]: { ...document.profiles![PROFILE_WITH_CHROME], chrome: { ...chrome, version: move.version, url: move.url, sha256: move.sha256 } } };
    if (jsonText(next) === jsonText(document)) return text;
    return jsonText({ ...next, resolvedAt: changes.resolvedAt });
  },
};

const desktopPins: PinFile = {
  path: DESKTOP_PINS,
  read(text) {
    return text
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([name, , , , arch]) => name === "chrome" && ARCHES.includes(arch ?? ""))
      .map(([name, file, url, sha256, arch]) => {
        const version = chromeVersion(file!);
        return { path: DESKTOP_PINS, family: "linux" as const, name: name!, arch: arch as PinArch, version, url: url!, sha256: sha256!, entry: { name: name!, arch: arch!, version, url: url!, sha256: sha256! } };
      });
  },
  write(text, changes) {
    return text
      .split("\n")
      .map((line) => {
        const [name, , , , arch = ""] = line.split("\t");
        const move = name === "chrome" ? changes.moves.get(pinKey({ path: DESKTOP_PINS, name, arch: arch as PinArch })) : undefined;
        return move ? [name, move.url.split("/").at(-1)!, move.url, move.sha256, arch].join("\t") : line;
      })
      .join("\n");
  },
};

const windowsPins: PinFile = {
  path: WINDOWS_PINS,
  read: (text) => toolPins(WINDOWS_PINS, "windows", JSON.parse(text) as PinsDocument),
  write(text, changes) {
    const document = JSON.parse(text) as PinsDocument;
    const next = jsonText({ ...document, tools: movedTools(WINDOWS_PINS, document, changes.moves) });
    return next === jsonText(document) ? text : next;
  },
};

function shellVariable(text: string, name: string): string | null {
  return new RegExp(`^${name}=(\\S+)$`, "m").exec(text)?.[1] ?? null;
}

function shellScript(path: string, family: PinFamily, arch: PinArch): PinFile {
  return {
    path,
    read(text) {
      return Object.entries(SHELL_PREFIX).flatMap(([name, prefix]) => {
        const version = shellVariable(text, `${prefix}_VERSION`);
        if (!version) return [];
        const sha256 = shellVariable(text, `${prefix}_SHA256`);
        const template = new RegExp(`https://[^"'\\s]*\\$\\{?${prefix}_VERSION\\}?[^"'\\s]*`).exec(text)?.[0];
        if (!sha256 || !template) throw new Error(`${path} pins ${name} ${version} with no ${sha256 ? "URL that names $" + prefix + "_VERSION" : prefix + "_SHA256"}`);
        const url = template.replace(new RegExp(`\\$\\{?${prefix}_VERSION\\}?`, "g"), version);
        return [{ path, family, name, arch, version, url, sha256, entry: { name, arch, version, url, sha256 } }];
      });
    },
    write(text, changes) {
      let next = text;
      for (const [name, prefix] of Object.entries(SHELL_PREFIX)) {
        const move = changes.moves.get(pinKey({ path, name, arch }));
        const old = shellVariable(next, `${prefix}_SHA256`);
        if (!move || !old) continue;
        next = next.replace(new RegExp(`^${prefix}_VERSION=\\S+$`, "m"), `${prefix}_VERSION=${move.version}`).replace(new RegExp(`^${prefix}_SHA256=\\S+$`, "m"), `${prefix}_SHA256=${sameCase(old, move.sha256)}`);
      }
      return next;
    },
  };
}

const macSetup = shellScript(MAC_SETUP, "macos", "arm64");

export const PIN_FILES: readonly PinFile[] = [
  linuxPins,
  desktopPins,
  windowsPins,
  shellScript("proxmox-qemu/build.sh", "windows", "x86_64"),
  shellScript("tart/prepare-windows-image.sh", "windows", "arm64"),
  macSetup,
];

export async function readPins(setup: string, files: readonly PinFile[] = PIN_FILES): Promise<FollowedPin[]> {
  const read = await Promise.all(files.map(async (file) => file.read(await readFile(join(setup, file.path), "utf8"))));
  return read.flat();
}

const INSTALLED_AS_PINNED: readonly PinFile[] = [windowsPins, macSetup];

export function installedPins(setup: string): Promise<FollowedPin[]> {
  return readPins(setup, INSTALLED_AS_PINNED);
}
