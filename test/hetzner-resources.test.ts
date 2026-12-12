import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcquireHooks, BoxIdentity } from "../src/backends/types.ts";
import { MemoryStorage } from "./helpers.ts";
import { respond } from "./fake-hetzner.ts";
import { hetznerConfig, hetznerWorld } from "./fake-hetzner-world.ts";

const hooks: AcquireHooks = { claim: async () => {}, starting: async () => {}, timing: () => {} };
const signal = () => AbortSignal.timeout(30_000);
const DAY_MS = 24 * 3_600_000;
const builds = { buildImage: async () => {}, runOnHost: async () => ({ exitCode: 0, stderr: "" }), hostImageFingerprint: () => "fp1" };

let counter = 0;
function identity(): BoxIdentity {
  counter++;
  return { boxId: `bxres${String(counter).padStart(9, "0")}`, threadId: "thr_abc123", name: `calm-otter-${counter}`, kind: "linux", createdAt: 1_790_000_000_000, size: { cores: 2, memoryMiB: 4096, diskGiB: null, gpu: "none" } };
}

test("the primary IPs Hetzner makes with a host or a host image build server carry the install's label, and the sweep labels those of this install's servers that have none (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", builds);
  const guest = await hetzner.acquire(identity(), null, hooks, signal());
  const host = [...api.servers.values()].find((server) => server.name === guest.host)!;
  const ipsOf = (serverId: number) => [...api.primaryIps.values()].filter((ip) => ip.assigneeId === serverId);
  assert.deepEqual(ipsOf(host.id).map((ip) => ip.type), ["ipv4", "ipv6"]);
  for (const ip of ipsOf(host.id)) assert.deepEqual(ip.labels, { "bbbox-install": "test", "bbbox-host": host.labels["bbbox-host"], "bbbox-role": "host" });

  const buildLabels: Record<string, string>[] = [];
  api.intercept = (call) => {
    if (call.method === "POST" && call.path.endsWith("/actions/create_image")) {
      const build = [...api.servers.values()].find((server) => server.labels["bbbox-role"] === "image-build")!;
      buildLabels.push(...ipsOf(build.id).map((ip) => ip.labels));
    }
    return undefined;
  };
  await hetzner.buildHostImage("there is no host image yet", signal());
  assert.equal(buildLabels.length, 2);
  for (const labels of buildLabels) assert.equal(labels["bbbox-install"], "test");
  assert.equal([...api.primaryIps.values()].filter((ip) => ip.assigneeId === null).length, 0, "the build's addresses went with its server");

  for (const ip of ipsOf(host.id)) ip.labels = {};
  const unlabelled = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.unlabelled")!;
  assert.equal(unlabelled.status, "ok", "an address on this install's own server is its own");
  await hetzner.maintain(signal());
  for (const ip of ipsOf(host.id)) assert.deepEqual(ip.labels, { "bbbox-install": "test", "bbbox-host": host.labels["bbbox-host"], "bbbox-role": "host" });
});

test("a host whose primary IP Hetzner does not label is kept and used, the failure is logged, and the sweep labels the IP later (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const lines: string[] = [];
  const hetzner = backend(hetznerConfig(), new MemoryStorage(), "test", {}, { log: (line: string) => void lines.push(line) });
  api.intercept = (call) => (call.method === "PUT" && call.path.startsWith("/primary_ips/") ? { respond: respond(422, "Unprocessable Entity", { error: { code: "invalid_input", message: "labels could not be set" } }) } : undefined);
  const guest = await hetzner.acquire(identity(), null, hooks, signal());
  const host = [...api.servers.values()].find((server) => server.name === guest.host)!;
  assert.ok(host, "the host is kept");
  assert.equal(api.calls.filter((call) => call.method === "DELETE" && call.path.startsWith("/servers/")).length, 0, "no server is deleted");
  assert.ok(lines.some((line) => line.startsWith(`Hetzner Cloud did not label primary IP `) && line.includes(`of server ${host.name}, so the sweep labels it: `)), lines.join("\n"));
  api.intercept = undefined;
  await hetzner.maintain(signal());
  for (const ip of [...api.primaryIps.values()].filter((each) => each.assigneeId === host.id)) assert.equal(ip.labels["bbbox-install"], "test");
});

test("the Host image check prices kept snapshots from Hetzner Cloud's pricing, as the resources check does (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend(hetznerConfig({ hostImage: "ubuntu-26.04", hostImageLabel: "ubuntu-26.04" }), new MemoryStorage(), "test", builds);
  api.snapshotEurosAGBAMonth = 0.1;
  await hetzner.buildHostImage("there is no host image yet", signal());
  const checks = (await hetzner.doctor(signal())).checks;
  assert.match(checks.find((each) => each.id === "hetzner.image")!.detail, / 1 kept, 4\.2 GB, about EUR 0\.42 a month\./);
  assert.match(checks.find((each) => each.id === "hetzner.resources")!.detail, /Snapshots: \d+ \(4\.2 GB\), about EUR 0\.42 a month\./);
});

test("the doctor lists this install's servers, primary IPs, volumes and snapshots with their cost by the hour, so far this month, or by the month (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  const guest = await hetzner.acquire(identity(), null, hooks, signal());
  api.addVolume({ name: "data", size: 10, location: "nbg1", labels: { "bbbox-install": "test" }, serverId: null });
  api.addVolume({ name: "theirs", size: 10, location: "nbg1", labels: { "bbbox-install": "other" }, serverId: null });
  api.images.set(4242, { id: 4242, description: "host image", status: "available", created: "2026-10-22T09:00:00+00:00", labels: { "bbbox-install": "test", "bbbox-role": "host-image" }, imageSize: 4.2, createdFrom: 1 });
  api.advanceClock(2 * 3_600_000);
  const resources = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.resources")!;
  assert.equal(resources.status, "ok");
  const host = guest.host!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(
    resources.detail,
    new RegExp(
      `^Servers: ${host} \\(cpx42\\), EUR 0\\.1114 an hour, EUR 0\\.22 so far this month\\. ` +
        `Primary IPs: 203\\.0\\.113\\.\\d+ \\(IPv4, on ${host}\\), EUR 0\\.0008 an hour, EUR 0\\.00 so far this month; 2001:db8:\\S+ \\(IPv6, on ${host}\\), EUR 0\\.0000 an hour, EUR 0\\.00 so far this month\\. ` +
        `Volumes: data \\(10 GB\\), about EUR 0\\.44 a month\\. ` +
        `Snapshots: 4242 \\(4\\.2 GB\\), about EUR 0\\.05 a month\\. ` +
        `Its servers and primary IPs cost EUR 0\\.1122 an hour now\\.$`,
    ),
  );
});

test("the doctor warns of a server, primary IP or volume with no label, with its name, age and cost, and BB Box deletes none of them (#1572)", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend();
  await hetzner.acquire(identity(), null, hooks, signal());
  const ok = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.unlabelled")!;
  assert.equal(ok.status, "ok");
  assert.equal(ok.detail, "Every server, primary IP and volume in the project carries a bbbox-install label.");
  const threeDaysAgo = api.now - 3 * DAY_MS;
  const web = api.addServer({ name: "web-1", labels: {}, serverType: "cpx32", location: "nbg1", ipv4: "192.0.2.10", createdAtMs: threeDaysAgo });
  api.addPrimaryIp({ name: "spare-ip", ip: "192.0.2.20", type: "ipv4", location: "nbg1", labels: {}, assigneeId: null, createdAtMs: threeDaysAgo });
  api.addVolume({ name: "old-data", size: 50, location: "nbg1", labels: {}, serverId: null, createdAtMs: threeDaysAgo });
  api.addServer({ name: "other-install-host", labels: { "bbbox-install": "other", "bbbox-role": "host", "bbbox-host": "zzzz0000" }, serverType: "cpx42", location: "nbg1", ipv4: "192.0.2.30" });
  api.advanceClock(11 * 60_000);
  await hetzner.maintain(signal());
  assert.ok(api.servers.has(web.id), "the unlabelled server stays");
  assert.ok([...api.primaryIps.values()].some((ip) => ip.name === "spare-ip"), "the unlabelled address stays");
  assert.ok([...api.volumes.values()].some((volume) => volume.name === "old-data"), "the unlabelled volume stays");
  const warned = (await hetzner.doctor(signal())).checks.find((each) => each.id === "hetzner.unlabelled")!;
  assert.equal(warned.status, "warn");
  const at = (ms: number) => new Date(ms).toISOString();
  assert.equal(
    warned.detail,
    `web-1, a cpx32 server made ${at(threeDaysAgo)}, 3 days ago, EUR 0.0569 an hour, EUR 4.15 so far this month; ` +
      `spare-ip, a primary IPv4 address 192.0.2.20 on no server, made ${at(threeDaysAgo)}, 3 days ago, EUR 0.0008 an hour, EUR 0.06 so far this month; ` +
      `old-data, a 50 GB volume made ${at(threeDaysAgo)}, 3 days ago, about EUR 2.20 a month. ` +
      "They carry no bbbox-install label, so BB Box cannot tell whether they are yours. BB Box never deletes them.",
  );
  assert.equal(warned.fix, "Check each in Hetzner's Console, and delete any you do not need.");
});

test("where Hetzner Cloud gives no IPv4 price or a snapshot's size, the doctor says how many parts are not known and gives no total that counts them as nothing", async () => {
  const { api, backend } = hetznerWorld();
  const hetzner = backend(hetznerConfig({ monthlyLimitEurosBeforeVat: 50 }));
  await hetzner.acquire(identity(), null, hooks, signal());
  const image = (id: number, imageSize: number | null) => api.images.set(id, { id, description: "host image", status: "available", created: "2026-10-22T09:00:00+00:00", labels: { "bbbox-install": "test", "bbbox-role": "host-image" }, imageSize, createdFrom: 1 });
  image(4242, 4.2);
  image(4243, null);
  api.ipv4Priced = false;
  api.advanceClock(2 * 3_600_000);
  const checks = (await hetzner.doctor(signal())).checks;
  const detail = (id: string) => checks.find((each) => each.id === id)!.detail;
  assert.match(detail("hetzner.resources"), /IPv4, on \S+\), its price not known;/);
  assert.match(detail("hetzner.resources"), / The 2 of its servers and primary IPs whose list price BB Box could read cost EUR 0\.1114 an hour now\. It could not read the list price of 1, so what they all cost now is not known\.$/);
  assert.match(detail("hetzner.image"), / 2 kept\. The 1 whose size is known hold 4\.2 GB, about EUR 0\.05 a month\. The size of 1 is not known yet, so what they all cost is not known\./);
  const hours = checks.find((each) => each.id === "hetzner.spend")!;
  assert.equal(hours.status, "warn");
  assert.match(hours.detail, /^BB Box cannot count the hours of hosts and image builds so far this month at list price, with IPv4: Hetzner Cloud gives no price for an IPv4 address in \S+, so the list price of a host with IPv4 is not known\.$/);
  assert.doesNotMatch(hours.detail, /EUR/);
});
