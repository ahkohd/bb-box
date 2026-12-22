import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { encoderProbeScript } from "../src/backends/encoder-probe.ts";
import { macStreamCommand } from "../src/backends/mac-stream.ts";
import {
  baseScript,
  captureScript,
  claimScript,
  cloneScript,
  deleteScript,
  detachedBuildScript,
  discardStateScript,
  endedScript,
  followBuildScript,
  forgetImageScript,
  holdScript,
  holderScript,
  ipScript,
  leasedAddressScript,
  macScript,
  ownerScript,
  powerScript,
  pruneBaseScript,
  relabelScript,
  replaceScript,
  sizeScript,
  spotlightScript,
  startScript,
  stateScript,
  stopBuildScript,
  stopScript,
  turnSh,
  vmStateScript,
  vncScript,
  warmScript,
} from "../src/backends/tart/host.ts";
import { macProbeScript } from "../src/core/mac-capabilities.ts";
import { macInputCommand } from "../src/core/mac-input.ts";

const REPO = new URL("..", import.meta.url).pathname;

interface QuoteHit {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

function isWordBoundary(ch: string | undefined): boolean {
  return ch === undefined || /[\s;|&()<>]/.test(ch);
}

function readHeredocDelimiter(source: string, start: number): { readonly delimiter: string; readonly end: number } | null {
  let i = start;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) i++;
  let delimiter = "";
  while (i < source.length) {
    const ch = source[i]!;
    if (/[\s;|&()<>]/.test(ch)) break;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < source.length && source[i] !== quote && source[i] !== "\n") {
        delimiter += source[i]!;
        i++;
      }
      if (i < source.length && source[i] === quote) i++;
      continue;
    }
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
      delimiter += source[i + 1]!;
      i += 2;
      continue;
    }
    delimiter += ch;
    i++;
  }
  return delimiter.length > 0 ? { delimiter, end: i } : null;
}

function matchDoubleQuotedExpansionOperator(source: string, braceStart: number): number {
  let i = braceStart + 2;
  if (i >= source.length) return -1;
  if (/[A-Za-z_]/.test(source[i]!)) {
    while (i < source.length && /[A-Za-z0-9_]/.test(source[i]!)) i++;
  } else if (/[0-9@*#?$!-]/.test(source[i]!)) {
    i++;
    while (i < source.length && /[0-9]/.test(source[i]!)) i++;
  } else {
    return -1;
  }
  if (source[i] === ":" && (source[i + 1] === "-" || source[i + 1] === "=" || source[i + 1] === "+" || source[i + 1] === "?")) {
    return i + 2;
  }
  return -1;
}

export function findQuotedExpansionQuotes(file: string, source: string): readonly QuoteHit[] {
  const hits: QuoteHit[] = [];
  const lines = source.split("\n");
  let i = 0;
  let line = 1;

  function recordHit(hitLine: number): void {
    const snippet = (lines[hitLine - 1] ?? "").trim();
    if (!hits.some((existing) => existing.line === hitLine && existing.snippet === snippet)) {
      hits.push({ file, line: hitLine, snippet });
    }
  }

  function advance(): string {
    const ch = source[i++]!;
    if (ch === "\n") line++;
    return ch;
  }

  function skipHeredocBodies(heredocs: PendingHeredoc[]): void {
    for (const heredoc of heredocs) {
      while (i < source.length) {
        const lineStart = i;
        while (i < source.length && source[i] !== "\n") i++;
        let text = source.slice(lineStart, i);
        if (text.endsWith("\r")) text = text.slice(0, -1);
        if (heredoc.stripTabs) text = text.replace(/^\t+/, "");
        if (i < source.length && source[i] === "\n") {
          i++;
          line++;
        }
        if (text === heredoc.delimiter) break;
      }
    }
    heredocs.length = 0;
  }

  function scanCommandSub(): void {
    i += 2;
    let parenDepth = 1;
    const heredocs: PendingHeredoc[] = [];
    while (i < source.length && parenDepth > 0) {
      const ch = source[i]!;
      if (ch === "\n") {
        advance();
        if (heredocs.length > 0) skipHeredocBodies(heredocs);
        continue;
      }
      if (ch === "\\") {
        advance();
        if (i < source.length) advance();
        continue;
      }
      if (ch === "'") {
        advance();
        while (i < source.length && source[i] !== "'") advance();
        if (i < source.length) advance();
        continue;
      }
      if (ch === '"') {
        scanDoubleQuoted();
        continue;
      }
      if (ch === "#" && isWordBoundary(source[i - 1])) {
        while (i < source.length && source[i] !== "\n") advance();
        continue;
      }
      if (ch === "<" && source[i + 1] === "<" && source[i + 2] !== "<") {
        const stripTabs = source[i + 2] === "-";
        const delim = readHeredocDelimiter(source, i + (stripTabs ? 3 : 2));
        if (delim) {
          heredocs.push({ delimiter: delim.delimiter, stripTabs });
          i = delim.end;
          continue;
        }
      }
      if (ch === "$" && source[i + 1] === "(" && source[i + 2] !== "(") {
        scanCommandSub();
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        advance();
        continue;
      }
      if (ch === ")") {
        parenDepth--;
        advance();
        continue;
      }
      advance();
    }
  }

  function scanExpansionWord(wordStart: number): void {
    i = wordStart;
    let braceDepth = 1;
    while (i < source.length && braceDepth > 0) {
      const ch = source[i]!;
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "}" || next === "\n") {
          advance();
          advance();
          continue;
        }
        advance();
        continue;
      }
      if (ch === "$" && source[i + 1] === "(" && source[i + 2] !== "(") {
        scanCommandSub();
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        const nestedWord = matchDoubleQuotedExpansionOperator(source, i);
        if (nestedWord >= 0) {
          scanExpansionWord(nestedWord);
        } else {
          braceDepth++;
          i += 2;
        }
        continue;
      }
      if (ch === "}") {
        braceDepth--;
        advance();
        continue;
      }
      if (ch === "'" || ch === '"') {
        recordHit(line);
        advance();
        continue;
      }
      advance();
    }
  }

  function scanDoubleQuoted(): void {
    advance();
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "\\") {
        advance();
        if (i < source.length) advance();
        continue;
      }
      if (ch === '"') {
        advance();
        return;
      }
      if (ch === "$" && source[i + 1] === "(" && source[i + 2] !== "(") {
        scanCommandSub();
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        const wordStart = matchDoubleQuotedExpansionOperator(source, i);
        if (wordStart >= 0) {
          scanExpansionWord(wordStart);
          continue;
        }
      }
      advance();
    }
  }

  const heredocs: PendingHeredoc[] = [];
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\n") {
      advance();
      if (heredocs.length > 0) skipHeredocBodies(heredocs);
      continue;
    }
    if (ch === "\\") {
      advance();
      if (i < source.length) advance();
      continue;
    }
    if (ch === "'") {
      advance();
      while (i < source.length && source[i] !== "'") advance();
      if (i < source.length) advance();
      continue;
    }
    if (ch === '"') {
      scanDoubleQuoted();
      continue;
    }
    if (ch === "#" && isWordBoundary(source[i - 1])) {
      while (i < source.length && source[i] !== "\n") advance();
      continue;
    }
    if (ch === "<" && source[i + 1] === "<" && source[i + 2] !== "<") {
      const stripTabs = source[i + 2] === "-";
      const delim = readHeredocDelimiter(source, i + (stripTabs ? 3 : 2));
      if (delim) {
        heredocs.push({ delimiter: delim.delimiter, stripTabs });
        i = delim.end;
        continue;
      }
    }
    if (ch === "$" && source[i + 1] === "(" && source[i + 2] !== "(") {
      scanCommandSub();
      continue;
    }
    advance();
  }
  return hits;
}

function shellFilesUnder(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...shellFilesUnder(full));
    else if (entry.name.endsWith(".sh")) results.push(full);
  }
  return results.sort();
}

function macShellFiles(): string[] {
  const sshPoolDir = join(REPO, "setup/ssh-pool");
  const sshPoolMac = readdirSync(sshPoolDir)
    .filter((name) => name === "machine-mac.sh" || name === "setup-mac.sh" || (name.startsWith("mac-") && name.endsWith(".sh")))
    .sort()
    .map((name) => join(sshPoolDir, name));
  const tartScripts = shellFilesUnder(join(REPO, "setup/tart"));
  const deviceScript = join(REPO, "src/device/bb-box-device.sh");
  return [...sshPoolMac, ...tartScripts, deviceScript];
}

function macInlineScripts(): readonly { readonly name: string; readonly source: string }[] {
  return [
    { name: "src/core/mac-capabilities.ts:macProbeScript", source: macProbeScript() },
    { name: "src/backends/encoder-probe.ts:encoderProbeScript", source: encoderProbeScript() },
    { name: "src/backends/mac-stream.ts:macStreamCommand", source: macStreamCommand() },
    { name: "src/core/mac-input.ts:macInputCommand", source: macInputCommand() },
    { name: "src/backends/tart/host.ts:turnSh", source: turnSh(10) },
    { name: "src/backends/tart/host.ts:stateScript(true)", source: stateScript(true) },
    { name: "src/backends/tart/host.ts:stateScript(false)", source: stateScript(false) },
    { name: "src/backends/tart/host.ts:detachedBuildScript", source: detachedBuildScript("/tmp/b", "true", ["echo", "ok"]) },
    { name: "src/backends/tart/host.ts:followBuildScript", source: followBuildScript("/tmp/b", 0, 1024) },
    { name: "src/backends/tart/host.ts:stopBuildScript", source: stopBuildScript(123) },
    { name: "src/backends/tart/host.ts:claimScript", source: claimScript("vm", "install=a\n") },
    { name: "src/backends/tart/host.ts:warmScript", source: warmScript("vm", "inst", null) },
    { name: "src/backends/tart/host.ts:holdScript", source: holdScript("vm", "inst", "warm", "install=a\n") },
    { name: "src/backends/tart/host.ts:relabelScript", source: relabelScript("vm", "inst", "box", "install=a\n") },
    { name: "src/backends/tart/host.ts:macScript", source: macScript("vm", "192.0.2.1") },
    { name: "src/backends/tart/host.ts:ownerScript", source: ownerScript("vm") },
    { name: "src/backends/tart/host.ts:discardStateScript", source: discardStateScript("vm") },
    { name: "src/backends/tart/host.ts:cloneScript", source: cloneScript("img", "vm", 4, 8192) },
    { name: "src/backends/tart/host.ts:startScript", source: startScript("vm", 10) },
    { name: "src/backends/tart/host.ts:ipScript", source: ipScript("vm", 10) },
    { name: "src/backends/tart/host.ts:holderScript", source: holderScript("vm") },
    { name: "src/backends/tart/host.ts:vncScript", source: vncScript("vm") },
    { name: "src/backends/tart/host.ts:vmStateScript", source: vmStateScript("vm") },
    { name: "src/backends/tart/host.ts:spotlightScript", source: spotlightScript() },
    { name: "src/backends/tart/host.ts:powerScript", source: powerScript("vm", "inst", "box") },
    { name: "src/backends/tart/host.ts:leasedAddressScript", source: leasedAddressScript("vm", "inst", "box") },
    { name: "src/backends/tart/host.ts:endedScript", source: endedScript("vm", "inst", "box") },
    { name: "src/backends/tart/host.ts:stopScript", source: stopScript("vm", "inst", "box", "stop") },
    { name: "src/backends/tart/host.ts:sizeScript", source: sizeScript("vm", "inst", "box", { cpus: 4, memoryMiB: 8192, diskGB: 50 }) },
    { name: "src/backends/tart/host.ts:captureScript", source: captureScript("vm", "to", "rec", "install=a\n") },
    { name: "src/backends/tart/host.ts:replaceScript", source: replaceScript("from", "to", "inst") },
    { name: "src/backends/tart/host.ts:baseScript", source: baseScript("ghcr.io/example/mac:latest", 10, "inst") },
    { name: "src/backends/tart/host.ts:pruneBaseScript", source: pruneBaseScript("ghcr.io/example/mac:latest", "inst") },
    { name: "src/backends/tart/host.ts:forgetImageScript", source: forgetImageScript("vm") },
    { name: "src/backends/tart/host.ts:deleteScript", source: deleteScript("vm", "inst", "box") },
  ];
}

test("findQuotedExpansionQuotes catches quotes inside double-quoted :- := :+ :? words and ignores safe forms (141)", () => {
  const sample = [
    "#!/bin/sh",
    'fail "${snapshot_err:-Could not snapshot TCC\'s system database.}"',
    'x="${a:=it\'s}"',
    'y="${b:+has \'quote\'}"',
    'z="${c:?don\'t}"',
    'w="${d:-raw "quote"}"',
    'esc="${e:-back\\\'quote}"',
    'nested="$(echo "${f:-nested\'quote}")"',
    'safe_cmdsub="${CARRIED_SLOTS:+, or $(echo "$CARRIED_SLOTS" | sed \'s/ / or /\')}."',
    'safe_escaped="${node:+,\\"node\\":\\"$node\\"}"',
    "safe_single='${x:-it\"s}'",
    'safe_unquoted=${x:-\'ok\'}',
  ].join("\n");

  const hits = findQuotedExpansionQuotes("sample.sh", sample);
  assert.deepEqual(
    hits.map((hit) => `${hit.file}:${hit.line}`),
    ["sample.sh:2", "sample.sh:3", "sample.sh:4", "sample.sh:5", "sample.sh:6", "sample.sh:7", "sample.sh:8"],
  );
  assert.match(hits[0]!.snippet, /TCC's/);
});

test("no Mac shell script puts a quote inside the word of a double-quoted :- := :+ or :? expansion (141)", () => {
  const files = macShellFiles();
  assert.ok(files.some((path) => path.endsWith("setup/ssh-pool/machine-mac.sh")));
  assert.ok(files.some((path) => path.endsWith("setup/ssh-pool/setup-mac.sh")));
  assert.ok(files.some((path) => path.endsWith("setup/ssh-pool/mac-chrome.sh")));
  assert.ok(files.some((path) => path.endsWith("setup/ssh-pool/mac-ios.sh")));
  assert.ok(files.some((path) => path.endsWith("setup/tart/grant-tcc.sh")));

  const hits: QuoteHit[] = [];
  for (const file of files) {
    hits.push(...findQuotedExpansionQuotes(relative(REPO, file), readFileSync(file, "utf8")));
  }
  for (const entry of macInlineScripts()) {
    hits.push(...findQuotedExpansionQuotes(entry.name, entry.source));
  }
  assert.deepEqual(
    hits.map((hit) => `${hit.file}:${hit.line}: ${hit.snippet}`),
    [],
  );
});
