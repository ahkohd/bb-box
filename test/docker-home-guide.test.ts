import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers.ts";

const ON_LINUX_ONLY = { skip: process.platform === "linux" ? false : "The guide's restore runs GNU tools, in a Linux image." };

function restoreScript(home: string): string {
  const guide = readFileSync(new URL("../docs/guide/home-volume.md", import.meta.url), "utf8");
  const script = /--entrypoint sh "\$IMAGE" -c '\n([^']*)' < "home-\$BOX\.tar\.gz"/.exec(guide)?.[1];
  assert.ok(script, "the guide's restore command");
  return script.replace("cd /home/box", `cd '${home}'`);
}

function restore(home: string, archive: Buffer) {
  return spawnSync("sh", ["-c", restoreScript(home)], { input: archive, encoding: "utf8" });
}

function folderWith(files: Readonly<Record<string, string>>): string {
  const folder = tempDir("home-restore");
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), contents);
  }
  return folder;
}

const archiveOf = (folder: string) => execFileSync("tar", ["-C", folder, "-czf", "-", "."], { maxBuffer: 64 * 1024 * 1024 });
const filesIn = (home: string) => (readdirSync(home, { recursive: true }) as string[]).sort();

test("the guide's restore keeps the home as it was when the archive is cut short, and then replaces it with a whole one", ON_LINUX_ONLY, () => {
  const backup = folderWith({ "notes": "from the backup", ".config/app": "from the backup", "large": "x".repeat(4 * 1024 * 1024) });
  const home = folderWith({ "notes": "live", "newer": "live", ".hidden/file": "live" });
  const before = filesIn(home);
  const archive = archiveOf(backup);

  const cut = restore(home, archive.subarray(0, archive.length - 512));
  assert.notEqual(cut.status, 0);
  assert.deepEqual(filesIn(home), before);
  assert.equal(readFileSync(join(home, "notes"), "utf8"), "live");

  const whole = restore(home, archive);
  assert.equal(whole.status, 0, whole.stderr);
  assert.deepEqual(filesIn(home), filesIn(backup));
  assert.equal(readFileSync(join(home, "notes"), "utf8"), "from the backup");
});

test("the guide's restore leaves the home alone while an earlier one is unfinished", ON_LINUX_ONLY, () => {
  const home = folderWith({ ".bb-box-before-restore/notes": "earlier", "kept": "live" });
  const refused = restore(home, archiveOf(folderWith({ "notes": "from the backup" })));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /An earlier restore stopped part way/);
  assert.ok(existsSync(join(home, "kept")) && existsSync(join(home, ".bb-box-before-restore", "notes")));
});
