import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers.ts";

const ON_LINUX_ONLY = { skip: process.platform === "linux" ? false : "The guide's restore runs GNU tools, in a Linux image." };

function restoreScript(home: string): string {
  const guide = readFileSync(new URL("../docs/guide/home-volume.md", import.meta.url), "utf8");
  const script = /--entrypoint sh "\$IMAGE" -c '\n([^']*)' < "home-\$HOME_BOX\.tar\.gz"/.exec(guide)?.[1];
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

function guideCommand(first: string, last: string): string {
  const guide = readFileSync(new URL("../docs/guide/home-volume.md", import.meta.url), "utf8");
  const start = guide.indexOf(first);
  const end = guide.indexOf(last, start);
  assert.ok(start >= 0 && end >= 0, `the guide's command from ${first}`);
  return guide
    .slice(start, end + last.length)
    .replaceAll("<machine>", "worker")
    .replaceAll("<container>", "bbbox-worker")
    .replaceAll("<box ID>", "bx1")
    .replaceAll("<the linux image>", "worker:1");
}

function runWithDocker(folder: string, command: string, docker: string) {
  const bin = tempDir("guide-bin");
  for (const [name, script] of Object.entries({ docker, bb: 'echo "$*" >> bb-calls' })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return spawnSync("sh", ["-c", `HOME_VOLUME=bbbox-bx1-home; HOME_BOX=bx1; BOX=bx1; IMAGE=worker:1\n${command}`], { cwd: folder, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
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

test("the guide's backup replaces an earlier archive only with a whole one, and fails when it did not, with the machine started again", ON_LINUX_ONLY, () => {
  const backup = guideCommand("(\n  umask 077", "false; }");
  const folder = folderWith({ "home-bx1.tar.gz": "earlier" });
  for (const docker of [
    "exit 125",
    'case "$1" in volume) exit 0;; *) printf "not an archive";; esac',
    'case "$1" in volume) exit 0;; *) printf "" | gzip -c; exit 2;; esac',
  ]) {
    const failed = runWithDocker(folder, backup, docker);
    assert.notEqual(failed.status, 0, docker);
    assert.equal(readFileSync(join(folder, "home-bx1.tar.gz"), "utf8"), "earlier", docker);
  }

  const made = runWithDocker(folder, backup, 'case "$1" in volume) exit 0;; *) printf "whole" | gzip -c;; esac');
  assert.equal(made.status, 0, made.stderr);
  assert.equal(execFileSync("gzip", ["-dc", join(folder, "home-bx1.tar.gz")], { encoding: "utf8" }), "whole");
  assert.equal(existsSync(join(folder, "home-bx1.tar.gz.new")), false);
  assert.equal(readFileSync(join(folder, "bb-calls"), "utf8"), "box start worker --machine\n".repeat(4));
});

test("the guide's move of a home empties no volume that a container mounts, or that is not the box's", ON_LINUX_ONLY, () => {
  const move = guideCommand("CONTAINER=<container>", "\n   fi");
  const docker = (answers: { readonly users: string; readonly volume: string; readonly container: string }) => `echo "$1" >> docker-calls
case "$1" in
  ps) ${answers.users};;
  volume) echo '${answers.volume}';;
  inspect) echo '${answers.container}';;
esac`;
  const refused = [
    { users: "echo 0123456789ab", volume: "bx1", container: "bx1" },
    { users: "exit 1", volume: "bx1", container: "bx1" },
    { users: ":", volume: "", container: "bx1" },
    { users: ":", volume: "bx1", container: "bx2" },
  ];
  for (const answers of refused) {
    const folder = folderWith({});
    const left = runWithDocker(folder, move, docker(answers));
    assert.equal(left.status, 1, JSON.stringify(answers));
    assert.match(left.stderr, /Nothing was copied/);
    assert.doesNotMatch(readFileSync(join(folder, "docker-calls"), "utf8"), /^(cp|run)$/m);
  }

  const folder = folderWith({});
  assert.equal(runWithDocker(folder, move, docker({ users: ":", volume: "bx1", container: "bx1" })).status, 0);
  assert.match(readFileSync(join(folder, "docker-calls"), "utf8"), /^run$/m);
});

test("the guide's restore fails when the archive was not unpacked, with the machine started again", ON_LINUX_ONLY, () => {
  const block = guideCommand('gzip -t "home-$HOME_BOX.tar.gz" && docker run', "false; }");
  const folder = folderWith({});
  writeFileSync(join(folder, "home-bx1.tar.gz"), archiveOf(folderWith({ "notes": "from the backup" })));

  assert.equal(runWithDocker(folder, block, "exit 2").status, 1);
  assert.equal(runWithDocker(folder, block, "exit 0").status, 0);

  assert.equal(readFileSync(join(folder, "bb-calls"), "utf8"), "box start worker --machine\n".repeat(2));
});
