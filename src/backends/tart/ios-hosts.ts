import { randomBytes } from "node:crypto";
import type { DeviceRoom } from "../../core/mac-capabilities.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { placementData, readPlacement, slotDaemonPortOf, slotModelRefusal, slotPorts, slotUser, spareMaking, AskOrder, LAST_GENERATION, type SlotKind, type SlotLender, type SlotPlacement, type SlotTaken, type SlotTier } from "../../core/device-host.ts";
import { hostSizingWords, sizeHost, type HostSizing, type SlotsSizedBy } from "../../core/slot-sizing.ts";
import { pause } from "../../transports/ready.ts";
import { quote } from "../../transports/process.ts";
import type { RunResult, SshAccess } from "../../transports/types.ts";
import type { SshTransport } from "../../transports/ssh.ts";
import { setupDir } from "../setup-dir.ts";
import { BackendError, type AcquireHooks, type BoxIdentity, type BoxTransports, type DoctorCheck, type Guest, type HeldGuest, type PowerState, type StopReason } from "../types.ts";
import type { IosHostsConfig, TartConfig, TartHost } from "./config.ts";
import { DEVICE_HOST_EXITS, DEVICE_HOST_HELPER, DEVICE_HOST_HELPER_VERSION, claimantInput, helperCommand, keepServerApp, keptAppWords, parseHostStatus, slotDaemonKeptByHost, type HostStatus, type ServerApp, type SlotClaimant } from "./device-host.ts";
import { claimScript, ownerText, parseFields, script, type HostState } from "./host.ts";
import { PRODUCT } from "../../brand.ts";

export const HOST_ROLE = "device-host";
export const HOST_VM_PREFIX = "bb-box-host-";
export const HOST_STARTING_MS = 55_000;
export const SLOT_MAKING_MS = 33_000;
export const ABANDONED_START_MS = 5 * 60_000;
export const NEXT_SLOT_WORDS = "The next slot is likely free when a box on a shared host is released.";
const HOST_READY_MS = 10 * 60_000;
const SLOT_READY_MS = 5 * 60_000;
const CLAIM_WAIT_MS = 2_000;
const MEMORY_FREE_LEAST = 15;
const HELPER_SOURCE = "tart/ios/device-host.sh";
const POLL_MS = 1_000;
const STATES_REUSED_MS = 15_000;
const LEAVING_WAIT_MS = 5 * 60_000;
const ROOM_POLL_MS = 10_000;
const DELETING_LEFT_MS = 2 * 60_000;
const HANDING_OVER_MS = 5 * 60_000;
export const START_BEAT_MS = 30_000;
export const START_LIVE_MS = 2 * 60_000;
const APP_TRIED_AGAIN_MS = 30 * 60_000;
const APP_INSTALL_MS = 5 * 60_000;
const SERVER_APP_REUSED_MS = 2 * 60_000;
export const DOCTOR_HOST_MS = 15_000;
const SHMEM_BOOT_WAIT_MS = 30_000;
const CHAIN_WAIT_LOGGED_MS = 2_000;

export type HostPhase = "starting" | "serving" | "failed";

export interface HostOwner {
  readonly vm: string;
  readonly mac: TartHost;
  readonly phase: HostPhase;
  readonly promised: readonly string[];
  readonly made: number;
  readonly image: string;
  readonly build: string | null;
  readonly settings: IosHostsConfig;
  readonly failure: string | null;
  readonly handingOverSince: number | null;
  readonly startBy: string | null;
  readonly startBeat: number | null;
  readonly firstStartFailure: string | null;
}

type StartOutcome = "done" | "elsewhere";
type PreparedHost = { readonly command: SshTransport; readonly booted: number };

export interface HostsAccess {
  readonly installId: string;
  config(): TartConfig;
  macs(): readonly TartHost[];
  mac(name: string | null): TartHost | null;
  states(signal?: AbortSignal): Promise<ReadonlyMap<string, HostState | Error>>;
  hostRoom(mac: TartHost, state: HostState | Error, settings: IosHostsConfig, leaving: ReadonlySet<string>): string | null;
  devices?(mac: TartHost): DeviceRoom;
  hardware?(mac: TartHost): boolean | null;
  measure?(signal?: AbortSignal): Promise<void>;
  placement<T>(task: () => Promise<T>): Promise<T>;
  encoderLoad?(mac: TartHost): number;
  placing(mac: TartHost, vm: string, memoryMiB: number): () => void;
  run(mac: TartHost, body: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult>;
  boot(mac: TartHost, vm: string, size: { readonly cores: number; readonly memoryMiB: number } | null, deadline: number, signal?: AbortSignal): Promise<string>;
  address(mac: TartHost, vm: string): Promise<string | null>;
  vmCommand(mac: TartHost, address: string): Promise<SshTransport>;
  slotAccess(mac: TartHost, address: string, user: string): Promise<{ readonly command: SshTransport; readonly access: SshAccess }>;
  waitAnswers(mac: TartHost, vm: string, access: SshAccess, deadline: number, signal?: AbortSignal): Promise<void>;
  deleteVm(mac: TartHost, vm: string, signal?: AbortSignal): Promise<void>;
  publicKey(): Promise<string>;
  logError(operation: string, error: unknown): void;
  log(message: string): void;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  serverApp?(signal?: AbortSignal): Promise<ServerApp | null>;
}

export interface SlotRef {
  readonly vm: string;
  readonly slot: string | null;
}

export function slotRefOf(guest: Guest): SlotRef | null {
  const vm = guest.data?.slotVm;
  if (typeof vm !== "string" || !vm.startsWith(HOST_VM_PREFIX)) return null;
  const slot = guest.data?.slot;
  return { vm, slot: typeof slot === "string" ? slot : null };
}

export function isHostOwner(fields: Readonly<Record<string, string>>): boolean {
  return fields.role === HOST_ROLE;
}

function wholeOf(text: string | undefined, fallback: number): number {
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : fallback;
}

export function readHostOwner(vm: string, mac: TartHost, fields: Readonly<Record<string, string>>, defaults: IosHostsConfig): HostOwner {
  const phase = fields["host-state"];
  return {
    vm,
    mac,
    phase: phase === "serving" || phase === "failed" ? phase : "starting",
    promised: (fields.promised ?? "").split(/\s+/).filter(Boolean),
    made: wholeOf(fields.made, 0),
    image: fields.image ?? "",
    build: fields.build || null,
    failure: fields.failed || null,
    handingOverSince: fields["handing-over"] && /^\d+$/.test(fields["handing-over"]) ? Number(fields["handing-over"]) : null,
    startBy: fields["start-by"] || null,
    startBeat: fields["start-beat"] && /^\d+$/.test(fields["start-beat"]) ? Number(fields["start-beat"]) : null,
    firstStartFailure: fields["first-start-failed"] || null,
    settings: {
      on: true,
      most: wholeOf(fields.most, defaults.most),
      ahead: wholeOf(fields.ahead, defaults.ahead),
      resettingMost: wholeOf(fields["resetting-most"], defaults.resettingMost),
      cores: wholeOf(fields.cores, defaults.cores),
      memoryGiB: wholeOf(fields["memory-gib"], defaults.memoryGiB),
      perMac: defaults.perMac,
      diskReserveGiB: wholeOf(fields["disk-reserve-gib"], defaults.diskReserveGiB),
      sizedBy: defaults.sizedBy,
    },
  };
}

const OWNER_LOCK = String.raw`l="$d/run/$vm.lock"
i=0
until mkdir "$l" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 100 ]; then rmdir "$l" 2>/dev/null; mkdir "$l" 2>/dev/null; break; fi
  sleep 0.1
done
trap 'rmdir "$l" 2>/dev/null' EXIT
mine_host() { grep -qxF "install=$1" "$f" 2>/dev/null && grep -qx 'role=${HOST_ROLE}' "$f"; }
value() { sed -n "s/^$1=//p" "$f" | head -n 1; }
rewrite() { { grep -v "^$1=" "$f"; printf '%s=%s\n' "$1" "$2"; } > "$f.new" && mv -f "$f.new" "$f"; }
`;

export function hostPromiseScript(vm: string, installId: string, box: string, most: number): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"; box=${quote(box)}
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
state=$(value host-state)
[ "$state" = starting ] || { echo "state=$state"; exit 0; }
promised=$(value promised)
case " $promised " in *" $box "*) echo promised; exit 0 ;; esac
[ "$(printf '%s\n' $promised | grep -c .)" -lt ${most} ] || { echo full; exit 0; }
rewrite promised "$(echo $promised $box)"
echo promised
`);
}

export function hostUnpromiseScript(vm: string, installId: string, box: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"; box=${quote(box)}
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
left=$(printf '%s\n' $(value promised) | grep -vxF "$box" | grep . | tr '\n' ' ')
rewrite promised "$(echo $left)"
echo "state=$(value host-state)"
echo "left=$(echo $left)"
`);
}

export function hostServingScript(vm: string, installId: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
rewrite handing-over "$(date +%s)"
rewrite host-state serving
grep -v -e '^start-by=' -e '^start-beat=' "$f" > "$f.new" && mv -f "$f.new" "$f"
echo "promised=$(value promised)"
`);
}

export function hostStartClaimScript(vm: string, installId: string, instance: string, liveMs: number = START_LIVE_MS): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"; me=${quote(instance)}
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
state=$(value host-state)
[ "$state" = starting ] || { echo "state=$state"; exit 0; }
by=$(value start-by); beat=$(value start-beat); now=$(date +%s)
case "$beat" in ''|*[!0-9]*) beat=0 ;; esac
if [ -n "$by" ] && [ "$by" != "$me" ] && [ $((now - beat)) -lt ${Math.ceil(liveMs / 1000)} ]; then echo "live=$by"; echo "beat=$beat"; exit 0; fi
rewrite start-by "$me"
rewrite start-beat "$now"
echo claimed
`);
}

export function hostStartBeatScript(vm: string, installId: string, instance: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"; me=${quote(instance)}
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
[ "$(value start-by)" = "$me" ] || { echo lost; exit 0; }
rewrite start-beat "$(date +%s)"
echo beat
`);
}

export function hostStartLeftScript(vm: string, installId: string, instance: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"; me=${quote(instance)}
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
[ "$(value start-by)" = "$me" ] || { echo lost; exit 0; }
grep -v -e '^start-by=' -e '^start-beat=' "$f" > "$f.new" && mv -f "$f.new" "$f"
echo left
`);
}

export function hostFirstStartFailedScript(vm: string, installId: string, words: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
rewrite first-start-failed ${quote(words.replace(/\s+/g, " "))}
echo noted
`);
}

export function hostCloneDiscardScript(vm: string, installId: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"
mine_host() { grep -qxF "install=$1" "$f" 2>/dev/null && grep -qx 'role=${HOST_ROLE}' "$f"; }
mine_host ${quote(installId)} || { echo gone; exit 0; }
if [ -n "$(state "$vm")" ]; then
  tart stop "$vm" --timeout 0 >/dev/null 2>&1
  settled "$vm" 300 || exit 1
  tart delete "$vm" || exit 1
fi
echo discarded
`);
}

export function hostHandedOverScript(vm: string, installId: string): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
grep -v '^handing-over=' "$f" > "$f.new" && mv -f "$f.new" "$f"
echo handed
`);
}

export function hostPhaseScript(vm: string, installId: string, phase: HostPhase, words: string | null = null): string {
  return script(String.raw`vm=${quote(vm)}; f="$d/owners/$vm"
${OWNER_LOCK}
mine_host ${quote(installId)} || { echo gone; exit 0; }
rewrite host-state ${quote(phase)}
${words ? `rewrite failed ${quote(words.replace(/\s+/g, " "))}` : ""}
echo "promised=$(value promised)"
`);
}

function helperInstallCommand(): string {
  return `sudo -n /bin/sh -c 'umask 022; mkdir -p "$(dirname "$1")" && cat > "$1.new" && chmod 755 "$1.new" && mv -f "$1.new" "$1"' sh ${DEVICE_HOST_HELPER}`;
}

function slotNameOf(id: string): { readonly carried: true; readonly generation: 1 | 2 } | { readonly carried: false; readonly generation: number } | null {
  if (id === "i1" || id === "i2") return { carried: true, generation: id === "i1" ? 1 : 2 };
  return /^\d+$/.test(id) && Number(id) >= 1 && Number(id) <= LAST_GENERATION ? { carried: false, generation: Number(id) } : null;
}

export function slotPlacement(vm: string, id: string, portBase: number, most: number): SlotPlacement | null {
  const name = slotNameOf(id);
  const place = (portBase - slotPorts(0).base) / slotPorts(0).count;
  if (!name || !Number.isInteger(place) || place < 0 || place >= most) return null;
  return { on: "slot", host: vm, hostOn: "tart", ...name, place, most };
}

interface Surveyed {
  readonly owner: HostOwner;
  readonly running: boolean;
  readonly address: string | null;
  readonly status: HostStatus | null;
  readonly why: string | null;
}

function heldCount(status: HostStatus): number {
  return status.slots.filter((slot) => slot.is === "held").length;
}

export function noRoomWords(vm: string, status: HostStatus): string | null {
  if (status.generation >= LAST_GENERATION) return `The shared iOS host ${vm} has given all its slot UIDs.`;
  if (status.counted + status.promises.length >= status.most) return `The shared iOS host ${vm} has all its ${status.most} slots making, ready, held or promised (${heldCount(status)} held).`;
  if (status.diskGiB !== null && status.diskGiB < status.diskReserveGiB) return `The shared iOS host ${vm} has ${status.diskGiB} GiB of disk free, under the ${status.diskReserveGiB} GiB it keeps.`;
  if (status.memoryFreePercent !== null && status.memoryFreePercent < MEMORY_FREE_LEAST) return `The shared iOS host ${vm} has ${status.memoryFreePercent}% of its memory free, under ${MEMORY_FREE_LEAST}%.`;
  return null;
}

export function sizeHostOnMac(mac: TartHost, known: HostState | null, config: TartConfig, hardware: boolean | null, macSet: SlotsSizedBy): HostSizing {
  const settings = config.iosHosts;
  const memoryGiB = known && known.memoryMiB > 0 ? Math.floor(known.memoryMiB / 1024) : null;
  const memoryLeftGiB = known && memoryGiB !== null ? Math.floor((known.memoryMiB - config.reserve.memoryMiB) / 1024 / settings.perMac) : null;
  const facts = { name: mac.name, cores: known?.cpus || null, performanceCores: known?.performanceCores ?? null, memoryGiB, chip: known?.chip ?? null, hardware };
  return sizeHost(facts, macSet, settings.sizedBy, settings, memoryLeftGiB);
}

export class IosHosts implements SlotLender {
  readonly on = "tart" as const;
  readonly #access: HostsAccess;
  readonly #starts = new Map<string, Promise<StartOutcome>>();
  readonly #instance = randomBytes(4).toString("hex");
  readonly #startsLeftTo = new Map<string, string>();
  readonly #appKeeping = new Set<string>();
  readonly #appTried = new Map<string, { readonly digest: string; readonly at: number }>();
  #serverAppRead: { readonly app: ServerApp | null; readonly at: number } | null = null;
  readonly #boots = new Map<string, Promise<void>>();
  readonly #bootedAt = new Map<string, number>();
  readonly #deletions = new Map<string, Promise<void>>();
  readonly #releasing = new Map<string, number>();
  #hostsSeen = false;
  #lastStates: { readonly at: number; readonly states: ReadonlyMap<string, HostState | Error> } | null = null;
  readonly #acquiring = new Map<string, number>();
  readonly #acquiringBoxes = new Set<string>();
  readonly #order = new AskOrder();
  readonly #stopping = new AbortController();
  readonly #doctorHostMs: number;
  #lock: Promise<unknown> = Promise.resolve();

  constructor(access: HostsAccess, doctorHostMs = DOCTOR_HOST_MS) {
    this.#access = access;
    this.#doctorHostMs = doctorHostMs;
  }

  get #settings(): IosHostsConfig {
    return this.#access.config().iosHosts;
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(task, task);
    this.#lock = next.catch(() => undefined);
    return next;
  }

  #sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return (this.#access.sleep ?? pause)(ms, signal);
  }

  lends(_kind: SlotKind): boolean {
    return this.#settings.on && !!this.#access.config().iosImage;
  }

  #owners(states: ReadonlyMap<string, HostState | Error>): HostOwner[] {
    const owners: HostOwner[] = this.#collect(states);
    if (owners.length) this.#hostsSeen = true;
    return owners;
  }

  #collect(states: ReadonlyMap<string, HostState | Error>): HostOwner[] {
    const owners: HostOwner[] = [];
    for (const mac of this.#access.macs()) {
      const state = states.get(mac.name);
      if (!state || state instanceof Error) continue;
      for (const [vm, fields] of state.owners) {
        if (fields.install !== this.#access.installId || !isHostOwner(fields)) continue;
        owners.push(readHostOwner(vm, mac, fields, this.#settings));
      }
    }
    return owners;
  }

  async #status(command: SshTransport, signal?: AbortSignal): Promise<HostStatus> {
    const result = await command.run(helperCommand("status"), { timeoutMs: 60_000, signal, maxOutputBytes: 1 << 20 });
    const status = result.exitCode === 0 ? parseHostStatus(result.stdout) : null;
    if (!status) throw new Error(`The shared iOS host's helper did not give its status: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    return status;
  }

  async #helper(command: SshTransport, verb: string, args: readonly string[], stdin: string, timeoutMs: number, signal?: AbortSignal): Promise<RunResult> {
    return command.run(helperCommand(verb, ...args), { stdin, timeoutMs, signal, maxOutputBytes: 1 << 16 });
  }

  #running(state: HostState | Error | undefined, vm: string): boolean {
    return !!state && !(state instanceof Error) && state.vms.some((each) => each.name === vm && each.running);
  }

  async #survey(states: ReadonlyMap<string, HostState | Error>, signal?: AbortSignal, boundMs: number | null = null): Promise<Surveyed[]> {
    return Promise.all(
      this.#owners(states).map(async (owner): Promise<Surveyed> => {
        const running = this.#running(states.get(owner.mac.name), owner.vm);
        if (owner.phase !== "serving" || !running) return { owner, running, address: null, status: null, why: null };
        let waitingOn = `its address from Tart on ${owner.mac.name}`;
        const bound = boundMs === null ? null : new AbortController();
        const timer = bound && setTimeout(() => bound.abort(), boundMs!);
        const hostSignal = bound ? (signal ? AbortSignal.any([signal, bound.signal]) : bound.signal) : signal;
        const look = async (): Promise<Surveyed> => {
          const address = await this.#access.address(owner.mac, owner.vm);
          if (!address) return { owner, running, address: null, status: null, why: `The shared iOS host ${owner.vm} on ${owner.mac.name} has no address.` };
          waitingOn = `its helper's status over SSH at ${address}, through ${owner.mac.name}`;
          const status = await this.#status(await this.#access.vmCommand(owner.mac, address), hostSignal);
          return { owner, running, address, status, why: null };
        };
        const gaveUp = bound && new Promise<never>((_, reject) => bound.signal.addEventListener("abort", () => reject(new Error("bounded")), { once: true }));
        try {
          return await (gaveUp ? Promise.race([look(), gaveUp]) : look());
        } catch (error) {
          if (bound?.signal.aborted) return { owner, running, address: null, status: null, why: `The shared iOS host ${owner.vm} on ${owner.mac.name} did not answer within ${Math.round(boundMs! / 1000)} s: ${PRODUCT} waited on ${waitingOn}.` };
          return { owner, running, address: null, status: null, why: `The shared iOS host ${owner.vm} on ${owner.mac.name} did not answer: ${error instanceof Error ? error.message : String(error)}` };
        } finally {
          if (timer) clearTimeout(timer);
        }
      }),
    );
  }

  #currentBuild(state: HostState | Error | undefined): string | null {
    const image = this.#access.config().iosImage;
    if (!image || !state || state instanceof Error) return null;
    return state.records.get(image)?.build ?? null;
  }

  #slotModel(states: ReadonlyMap<string, HostState | Error>): string | null {
    const image = this.#access.config().iosImage;
    for (const state of states.values()) {
      if (state instanceof Error || !image) continue;
      const model = state.records.get(image)?.devices?.[0]?.model;
      if (model) return model;
    }
    return null;
  }

  #hostSizing(mac: TartHost, state: HostState | Error | undefined): HostSizing {
    return sizeHostOnMac(mac, state && !(state instanceof Error) ? state : null, this.#access.config(), this.#access.hardware?.(mac) ?? null, mac.iosHostsSizedBy ?? {});
  }

  #settingsFor(mac: TartHost, state: HostState | Error | undefined): IosHostsConfig {
    const settings = this.#settings;
    const sizing = this.#hostSizing(mac, state);
    return { ...settings, most: sizing.most.value, cores: sizing.cores.value, memoryGiB: sizing.memoryGiB.value, ahead: Math.min(settings.ahead, sizing.most.value) };
  }

  #newHostWhy(mac: TartHost, states: ReadonlyMap<string, HostState | Error>, owners: readonly HostOwner[], leaving: ReadonlySet<string> = new Set()): string | null {
    const state = states.get(mac.name);
    if (!state || state instanceof Error) return `${mac.name} did not answer${state ? `: ${state.message}` : ""}`;
    const image = this.#access.config().iosImage;
    if (!image || !state.vms.some((vm) => vm.name === image)) return `${mac.name} has no iOS image ${image ?? ""}`;
    const devices = this.#access.devices?.(mac);
    if (devices?.is === "no") return devices.why.replace(/^It /, `${mac.name} `).replace(/\.$/, "");
    const here = owners.filter((owner) => owner.mac.name === mac.name && owner.phase !== "failed" && !leaving.has(owner.vm)).length;
    if (here >= this.#settings.perMac) return `${mac.name} runs ${here === 1 ? "a shared iOS host" : `${here} shared iOS hosts`} already, as many as it may (${this.#settings.perMac})`;
    return this.#access.hostRoom(mac, state, this.#settingsFor(mac, state), leaving);
  }

  #leavingOf(surveyed: readonly Surveyed[]): Set<string> {
    const deleting = surveyed.flatMap(({ owner, status }) => (status?.deletingSince != null ? [owner.vm] : []));
    const failedAndStopped = surveyed.flatMap(({ owner, running }) => (owner.phase === "failed" && !running ? [owner.vm] : []));
    return new Set([...this.#deletions.keys(), ...deleting, ...failedAndStopped]);
  }

  async #gone(mac: TartHost, leaving: ReadonlySet<string>, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + LEAVING_WAIT_MS;
    while (leaving.size && Date.now() < deadline) {
      const states = await this.#readStates(signal);
      const state = states.get(mac.name);
      if (state && !(state instanceof Error) && !state.vms.some((vm) => leaving.has(vm.name) && vm.running)) return;
      await this.#sleep(POLL_MS * 2, signal);
    }
  }

  async offer(kind: SlotKind, model: string | null, signal: AbortSignal): Promise<SlotTier> {
    if (!this.lends(kind)) return { tier: "wait", words: `Shared iOS hosts are off in ${PRODUCT}'s Tart settings.` };
    await this.#access.measure?.(signal);
    const states = await this.#readStates(signal);
    const slotModel = this.#slotModel(states);
    if (model && slotModel && model !== slotModel) return { tier: "wait", words: slotModelRefusal(slotModel, model) };
    const surveyed = await this.#survey(states, signal);
    const owners = surveyed.map((each) => each.owner);
    const leaving = this.#leavingOf(surveyed);
    const tiers: SlotTier[] = [];
    const words: string[] = [];
    const now = Date.now();
    for (const { owner, running, status, why } of surveyed) {
      if (why) words.push(why);
      if (owner.phase === "failed") continue;
      if (owner.phase === "starting") {
        if (owner.promised.length < owner.settings.most) tiers.push({ tier: "join", host: owner.vm, waitMs: Math.max(5_000, owner.made + HOST_STARTING_MS - now) });
        else words.push(`The shared iOS host ${owner.vm} starting on ${owner.mac.name} has all its ${owner.settings.most} slots promised.`);
        continue;
      }
      if (!running) {
        words.push(`The shared iOS host ${owner.vm} on ${owner.mac.name} is starting again.`);
        continue;
      }
      if (!status || status.deletingSince !== null) continue;
      if (status.helper < DEVICE_HOST_HELPER_VERSION) {
        words.push(`The shared iOS host ${owner.vm} on ${owner.mac.name} runs helper version ${status.helper}; this ${PRODUCT} needs version ${DEVICE_HOST_HELPER_VERSION}, so it lends no new ios or shared macos slot.`);
        continue;
      }
      if (!status.simShmemReady) {
        const waitLeftMs = this.#shmemBootWaitLeftMs(owner.vm, status, now);
        const draining = owner.build !== null && owner.build !== this.#currentBuild(states.get(owner.mac.name));
        if (waitLeftMs !== null && !(draining && this.#newHostWhy(owner.mac, states, owners, leaving) === null)) {
          const full = noRoomWords(owner.vm, status);
          if (!full) {
            tiers.push({ tier: "join", host: owner.vm, waitMs: Math.max(5_000, waitLeftMs) });
            continue;
          }
          words.push(full);
          continue;
        }
        words.push(`The simulator preferences shared memory on the shared iOS host ${owner.vm} on ${owner.mac.name} is not ready for this boot, so it lends no new ios or shared macos slot.`);
        continue;
      }
      const draining = owner.build !== null && owner.build !== this.#currentBuild(states.get(owner.mac.name));
      if (draining && this.#newHostWhy(owner.mac, states, owners, leaving) === null) continue;
      if (this.#order.slotForNewBox(owner.vm, status.slots, this.#acquiringBoxes)) {
        tiers.push({ tier: "ready", host: owner.vm, waitMs: CLAIM_WAIT_MS });
        continue;
      }
      const full = noRoomWords(owner.vm, status);
      if (status.slots.some((slot) => spareMaking(slot, null))) tiers.push({ tier: "join", host: owner.vm, waitMs: SLOT_MAKING_MS / 2 });
      else if (!full && !draining) tiers.push({ tier: "make", host: owner.vm, waitMs: SLOT_MAKING_MS });
      else words.push(full ?? `The shared iOS host ${owner.vm} on ${owner.mac.name} is on an older build of the iOS image, so it makes no new slot.`);
    }
    for (const mac of this.#access.macs()) {
      const why = this.#newHostWhy(mac, states, owners, leaving);
      if (why === null) tiers.push({ tier: "new-host", where: mac.name, waitMs: HOST_STARTING_MS, cost: "vm-slot" });
      else words.push(`No shared iOS host can start on ${mac.name}: ${why}.`);
    }
    const order = ["ready", "join", "make", "new-host"];
    const loadOf = (tier: SlotTier) => {
      const mac = tier.tier === "new-host" ? this.#access.mac(tier.where) : null;
      return mac ? (this.#access.encoderLoad?.(mac) ?? 0) : 0;
    };
    tiers.sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier) || loadOf(a) - loadOf(b) || ("waitMs" in a && "waitMs" in b ? a.waitMs - b.waitMs : 0));
    if (tiers[0]) return tiers[0];
    const freesFirst = surveyed.some(({ status }) => status && heldCount(status) > 0) ? ` ${NEXT_SLOT_WORDS}` : "";
    return { tier: "wait", words: `${[...new Set(words)].join(" ") || "No Mac can hold a shared iOS host now."}${freesFirst}` };
  }

  async take(choice: SlotTier, box: BoxIdentity, signal: AbortSignal): Promise<SlotTaken> {
    return this.#serial(async () => {
      const taken = await this.#take(choice, box, signal);
      const ref = "lost" in taken ? null : slotRefOf(taken);
      if (ref && ref.slot === null) this.#order.asked(ref.vm, box.boxId);
      return taken;
    });
  }

  async #take(choice: SlotTier, box: BoxIdentity, signal: AbortSignal): Promise<SlotTaken> {
    switch (choice.tier) {
      case "ready":
        return this.#claimReady(choice.host, box, signal);
      case "join":
      case "make":
        return this.#promise(choice.host, box, signal);
      case "new-host":
        return this.#newHost(choice.where, box, signal);
      default:
        return { lost: `The Tart backend cannot take a ${choice.tier} answer.` };
    }
  }

  async #recentStates(signal?: AbortSignal): Promise<ReadonlyMap<string, HostState | Error>> {
    const recent = this.#lastStates;
    if (recent && Date.now() - recent.at < STATES_REUSED_MS) return recent.states;
    return this.#readStates(signal);
  }

  async #readStates(signal?: AbortSignal): Promise<ReadonlyMap<string, HostState | Error>> {
    const states = await this.#access.states(signal);
    this.#lastStates = { at: Date.now(), states };
    return states;
  }

  async #ownerOf(vm: string, signal?: AbortSignal, recent = false): Promise<{ readonly owner: HostOwner | null; readonly states: ReadonlyMap<string, HostState | Error> }> {
    const states = recent ? await this.#recentStates(signal) : await this.#readStates(signal);
    return { owner: this.#owners(states).find((each) => each.vm === vm) ?? null, states };
  }

  #promiseGuest(mac: TartHost, vm: string, boxId: string): Guest {
    return { ref: `${vm}/for-${boxId}`, host: mac.name, address: null, size: null, data: { box: boxId, slotVm: vm } };
  }

  #slotGuest(mac: TartHost, vm: string, address: string | null, boxId: string, placement: SlotPlacement, id: string): Guest {
    return { ref: `${vm}/${id}`, host: mac.name, address, size: null, data: { box: boxId, slotVm: vm, slot: id, ...placementData(placement) } };
  }

  async #claimant(box: BoxIdentity): Promise<string> {
    const key = (await this.#access.publicKey()).trim();
    return `install=${this.#access.installId}\nbox=${box.boxId}\nthread=${box.threadId}\nname=${box.name}\nkind=${box.kind}\ncreated=${box.createdAt}\nkey=${key}\n`;
  }

  async #claim(mac: TartHost, vm: string, address: string, command: SshTransport, slot: string, box: BoxIdentity, most: number, signal?: AbortSignal): Promise<Guest | { readonly lost: string }> {
    const result = await this.#helper(command, "claim", [slot], await this.#claimant(box), 360_000, signal);
    if (result.exitCode !== DEVICE_HOST_EXITS.done) {
      const said = result.stderr.trim() || `exit code ${result.exitCode}`;
      if (result.exitCode === DEVICE_HOST_EXITS.lost || result.exitCode === DEVICE_HOST_EXITS.notReady || result.exitCode === DEVICE_HOST_EXITS.deleting) return { lost: said };
      throw new Error(`The shared iOS host ${vm} could not lend slot ${slot}: ${said}`);
    }
    const answer = parseFields(result.stdout);
    const placement = slotPlacement(vm, answer.slot ?? slot, Number(answer.ports), most);
    if (!placement) throw new Error(`The shared iOS host ${vm} lent slot ${slot}, but its answer could not be read: ${result.stdout.trim()}`);
    return this.#slotGuest(mac, vm, address, box.boxId, placement, answer.slot ?? slot);
  }

  async #claimReady(vm: string, box: BoxIdentity, signal: AbortSignal): Promise<SlotTaken> {
    const { owner } = await this.#ownerOf(vm, signal, true);
    if (!owner || owner.phase !== "serving") return { lost: `The shared iOS host ${vm} is no longer serving.` };
    const address = await this.#access.address(owner.mac, vm);
    if (!address) return { lost: `The shared iOS host ${vm} has no address.` };
    const command = await this.#access.vmCommand(owner.mac, address);
    const status = await this.#status(command, signal);
    const ready = this.#order.slotForNewBox(vm, status.slots, this.#acquiringBoxes);
    if (!ready) return { lost: `The shared iOS host ${vm} has no ready slot now that no box asked for earlier waits for.` };
    return this.#claim(owner.mac, vm, address, command, ready.id, box, status.most, signal);
  }

  async #promise(vm: string, box: BoxIdentity, signal: AbortSignal): Promise<SlotTaken> {
    const { owner } = await this.#ownerOf(vm, signal, true);
    if (!owner || owner.phase === "failed") return { lost: `The shared iOS host ${vm} is no longer there.` };
    if (owner.phase === "starting") {
      const said = (await this.#access.run(owner.mac, hostPromiseScript(vm, this.#access.installId, box.boxId, owner.settings.most), { signal })).stdout.trim();
      if (said === "promised") return this.#promiseGuest(owner.mac, vm, box.boxId);
      if (said !== "state=serving") return { lost: said === "full" ? `The shared iOS host ${vm} has all its slots promised.` : `The shared iOS host ${vm} is ${said}.` };
    }
    const address = await this.#access.address(owner.mac, vm);
    if (!address) return { lost: `The shared iOS host ${vm} has no address.` };
    const command = await this.#access.vmCommand(owner.mac, address);
    const result = await this.#helper(command, "promise", [], claimantInput(this.#claimantOf(box)), 90_000, signal);
    if (result.exitCode === DEVICE_HOST_EXITS.done) return this.#promiseGuest(owner.mac, vm, box.boxId);
    if (result.exitCode === DEVICE_HOST_EXITS.full && (await this.#status(command, signal)).slots.some((slot) => spareMaking(slot, null))) return this.#promiseGuest(owner.mac, vm, box.boxId);
    return { lost: result.stderr.trim() || `The shared iOS host ${vm} refused the promise, exit code ${result.exitCode}.` };
  }

  #claimantOf(box: { readonly boxId: string }): SlotClaimant {
    return { install: this.#access.installId, box: box.boxId };
  }

  async #newHost(macName: string, box: BoxIdentity, signal: AbortSignal): Promise<SlotTaken> {
    const mac = this.#access.mac(macName);
    if (!mac) return { lost: `There is no Mac ${macName} in ${PRODUCT}'s Tart settings.` };
    const image = this.#access.config().iosImage!;
    const asked = performance.now();
    return this.#access.placement(async (): Promise<SlotTaken> => {
      const queued = performance.now() - asked;
      if (queued >= CHAIN_WAIT_LOGGED_MS) this.#access.log(`A new shared iOS host for box ${box.name} waited ${(queued / 1000).toFixed(1)} s for the Tart backend's other placements.`);
      const states = await this.#readStates(signal);
      const settings = this.#settingsFor(mac, states.get(mac.name));
      const leaving = this.#leavingOf(await this.#survey(states, signal));
      const why = this.#newHostWhy(mac, states, this.#owners(states), leaving);
      if (why) return { lost: `No shared iOS host can start on ${mac.name} now: ${why}.` };
      const vm = `${HOST_VM_PREFIX}${randomBytes(5).toString("hex")}`;
      const owner = ownerText({
        install: this.#access.installId,
        role: HOST_ROLE,
        image,
        build: this.#currentBuild(states.get(mac.name)) ?? "",
        made: Date.now(),
        "host-state": "starting",
        promised: box.boxId,
        most: settings.most,
        ahead: settings.ahead,
        "resetting-most": settings.resettingMost,
        "disk-reserve-gib": settings.diskReserveGiB,
        cores: settings.cores,
        "memory-gib": settings.memoryGiB,
      });
      const claimed = (await this.#access.run(mac, claimScript(vm, owner), { signal })).stdout.trim();
      if (claimed !== "claimed") return { lost: `The name ${vm} was taken on ${mac.name}.` };
      const unplace = this.#access.placing(mac, vm, settings.memoryGiB * 1024);
      void this.#start(mac, vm, leaving).finally(unplace).catch(() => undefined);
      this.#access.log(`Starting shared iOS host ${vm} on ${mac.name} for box ${box.name}: ${hostSizingWords(this.#hostSizing(mac, states.get(mac.name)))}.`);
      return this.#promiseGuest(mac, vm, box.boxId);
    });
  }

  #bootAgain(mac: TartHost, vm: string): Promise<void> {
    const booting = this.#boots.get(vm);
    if (booting) return booting;
    const began = performance.now();
    const boot = this.#access
      .boot(mac, vm, null, Date.now() + HOST_READY_MS, this.#stopping.signal)
      .then(() => {
        this.#bootedAt.set(vm, Date.now());
        this.#access.log(`Shared iOS host ${vm} on ${mac.name} runs again, ${((performance.now() - began) / 1000).toFixed(1)} s after bb-box started it.`);
      })
      .finally(() => this.#boots.delete(vm));
    this.#boots.set(vm, boot);
    return boot;
  }

  #start(mac: TartHost, vm: string, leaving: ReadonlySet<string> = new Set()): Promise<StartOutcome> {
    const running = this.#starts.get(vm);
    if (running) return running;
    const started = this.#startHost(mac, vm, leaving).finally(() => this.#starts.delete(vm));
    this.#starts.set(vm, started);
    started.catch((error) => this.#access.logError(`start shared iOS host ${vm}`, error));
    return started;
  }

  async #startHost(mac: TartHost, vm: string, leaving: ReadonlySet<string>): Promise<StartOutcome> {
    const signal = this.#stopping.signal;
    const began = performance.now();
    const { owner: found } = await this.#ownerOf(vm, signal);
    if (!found) throw new Error(`The shared iOS host ${vm} on ${mac.name} has no owner file.`);
    const owner = found;
    const said = (await this.#access.run(mac, hostStartClaimScript(vm, this.#access.installId, this.#instance), { signal })).stdout;
    const claim = parseFields(said);
    if (claim.live) {
      if (this.#startsLeftTo.get(vm) !== claim.live) this.#access.log(`Shared iOS host ${vm} on ${mac.name} is being started by another bb-box instance, ${claim.live}, which said so at ${claim.beat ?? "?"}; this one waits for it.`);
      this.#startsLeftTo.set(vm, claim.live);
      return "elsewhere";
    }
    this.#startsLeftTo.delete(vm);
    if (said.trim() !== "claimed") return "done";
    const beat = setInterval(() => void this.#access.run(mac, hostStartBeatScript(vm, this.#access.installId, this.#instance), { signal, timeoutMs: START_BEAT_MS }).catch(() => undefined), START_BEAT_MS);
    beat.unref?.();
    try {
      await this.#gone(mac, leaving, signal);
      const { command, booted } = await this.#prepareOnFreshCloneIfFirstFails(mac, vm, owner.settings, signal);
      const promised = await this.#serial(async () => {
        const said = parseFields((await this.#access.run(mac, hostServingScript(vm, this.#access.installId), { signal })).stdout);
        const boxes = (said.promised ?? "").split(/\s+/).filter(Boolean);
        for (const box of boxes) {
          const result = await this.#helper(command, "promise", [], claimantInput({ install: this.#access.installId, box }), 90_000, signal);
          if (result.exitCode !== DEVICE_HOST_EXITS.done) this.#access.log(`Shared iOS host ${vm} did not take the promise for box ${box}: ${result.stderr.trim()}`);
        }
        await this.#access.run(mac, hostHandedOverScript(vm, this.#access.installId), { signal });
        return boxes;
      });
      this.#access.log(`Shared iOS host ${vm} on ${mac.name} serves, ${((performance.now() - began) / 1000).toFixed(1)} s after its start (its VM ${((booted - began) / 1000).toFixed(1)} s), for ${promised.length} boxes.`);
      if (!promised.length) await this.#vacate(mac, vm, command, signal);
      else void this.#keepApp(mac, vm, command, null);
      return "done";
    } catch (error) {
      if (signal.aborted) {
        await this.#access.run(mac, hostStartLeftScript(vm, this.#access.installId, this.#instance), { timeoutMs: 10_000 }).catch(() => undefined);
        throw error;
      }
      const words = error instanceof Error ? error.message : String(error);
      await this.#access.run(mac, hostPhaseScript(vm, this.#access.installId, "failed", words), { signal }).catch(() => undefined);
      await this.#tracked(vm, this.#access.deleteVm(mac, vm, signal)).catch((cause) => this.#access.logError(`delete shared iOS host ${vm}`, cause));
      throw new Error(`The shared iOS host ${vm} on ${mac.name} did not start: ${words}`);
    } finally {
      clearInterval(beat);
    }
  }

  async #prepareOnFreshCloneIfFirstFails(mac: TartHost, vm: string, settings: IosHostsConfig, signal: AbortSignal): Promise<PreparedHost> {
    try {
      return await this.#prepare(mac, vm, settings, signal);
    } catch (first) {
      if (signal.aborted || (first instanceof BackendError && first.code === "no_capacity")) throw first;
      const firstWords = first instanceof Error ? first.message : String(first);
      this.#access.log(`Shared iOS host ${vm} on ${mac.name} did not start, so bb-box deletes its VM and starts a fresh clone of the iOS image, once: ${firstWords}`);
      await this.#access.run(mac, hostFirstStartFailedScript(vm, this.#access.installId, firstWords), { signal });
      const discarded = (await this.#access.run(mac, hostCloneDiscardScript(vm, this.#access.installId), { timeoutMs: 120_000, signal })).stdout.trim();
      if (discarded !== "discarded") throw new Error(`${firstWords} Its owner file went before ${PRODUCT} could start a fresh clone.`);
      try {
        return await this.#prepare(mac, vm, settings, signal);
      } catch (second) {
        if (signal.aborted) throw second;
        const secondWords = second instanceof Error ? second.message : String(second);
        throw new Error(`${secondWords} That was a fresh clone's start; the first clone's failed too: ${firstWords}`);
      }
    }
  }

  async #prepare(mac: TartHost, vm: string, settings: IosHostsConfig, signal: AbortSignal): Promise<PreparedHost> {
    const address = await this.#bootWhenRoom(mac, vm, settings, signal);
    const booted = performance.now();
    try {
      const command = await this.#access.vmCommand(mac, address);
      await this.#installHelper(command, signal);
      const init = await this.#helper(
        command,
        "init",
        [],
        `most=${settings.most}\nahead=${settings.ahead}\nresetting-most=${settings.resettingMost}\ndisk-reserve-gib=${settings.diskReserveGiB}\n`,
        90_000,
        signal,
      );
      if (init.exitCode !== DEVICE_HOST_EXITS.done) throw new Error(`Its helper's init failed: ${init.stderr.trim() || `exit code ${init.exitCode}`}`);
      return { command, booted };
    } catch (error) {
      if (signal.aborted) throw error;
      throw await this.#stoppedWhileSetUp(mac, vm, error, signal);
    }
  }

  async #stoppedWhileSetUp(mac: TartHost, vm: string, error: unknown, signal: AbortSignal): Promise<unknown> {
    const states = await this.#readStates(signal).catch(() => null);
    if (!states || this.#running(states.get(mac.name), vm)) return error;
    return new Error(`Its VM stopped after it answered on SSH, before it served: ${error instanceof Error ? error.message : String(error)}`);
  }

  async #bootWhenRoom(mac: TartHost, vm: string, settings: IosHostsConfig, signal: AbortSignal): Promise<string> {
    const deadline = Date.now() + HOST_READY_MS;
    for (;;) {
      try {
        return await this.#access.boot(mac, vm, { cores: settings.cores, memoryMiB: settings.memoryGiB * 1024 }, deadline, signal);
      } catch (error) {
        if (!(error instanceof BackendError) || error.code !== "no_capacity" || Date.now() + ROOM_POLL_MS > deadline) throw error;
        this.#access.log(`Shared iOS host ${vm} waits for room on ${mac.name}: ${error.message}`);
        await this.#sleep(ROOM_POLL_MS, signal);
      }
    }
  }

  async #installHelper(command: SshTransport, signal?: AbortSignal): Promise<void> {
    const source = readFileSync(join(setupDir(), HELPER_SOURCE));
    const result = await command.run(helperInstallCommand(), { stdin: source, timeoutMs: 60_000, signal });
    if (result.exitCode !== 0) throw new Error(`${PRODUCT} could not install its device-host helper: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }

  async #vacate(mac: TartHost, vm: string, command: SshTransport, signal?: AbortSignal): Promise<boolean> {
    const result = await this.#helper(command, "vacate", [], `install=${this.#access.installId}\n`, 90_000, signal);
    if (result.exitCode !== DEVICE_HOST_EXITS.done || parseFields(result.stdout).last !== "yes") return false;
    await this.#deleteHost(mac, vm, signal);
    return true;
  }

  async #tracked(vm: string, deletion: Promise<void>): Promise<void> {
    this.#deletions.set(vm, deletion);
    try {
      await deletion;
    } finally {
      if (this.#deletions.get(vm) === deletion) this.#deletions.delete(vm);
    }
  }

  async #deleteHost(mac: TartHost, vm: string, signal?: AbortSignal): Promise<void> {
    const began = performance.now();
    await this.#tracked(vm, this.#access.deleteVm(mac, vm, signal));
    this.#access.log(`Deleted shared iOS host ${vm} on ${mac.name}, as its last box went, in ${((performance.now() - began) / 1000).toFixed(1)} s.`);
  }

  async #serving(mac: TartHost, vm: string, signal: AbortSignal): Promise<string> {
    const deadline = Date.now() + HOST_READY_MS;
    for (;;) {
      signal.throwIfAborted();
      const running = this.#starts.get(vm);
      if (running) {
        await Promise.race([running, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
        continue;
      }
      const { owner, states } = await this.#ownerOf(vm, signal);
      if (!owner) throw new Error(`The shared iOS host ${vm} on ${mac.name} is gone.`);
      if (owner.phase === "failed") throw new Error(`The shared iOS host ${vm} on ${mac.name} failed: ${owner.failure ?? "no reason recorded"}.`);
      if (owner.phase === "starting") {
        if ((await this.#start(mac, vm)) === "elsewhere") await this.#sleep(POLL_MS, signal);
        continue;
      }
      if (!this.#running(states.get(mac.name), vm)) {
        await this.#bootAgain(mac, vm);
        continue;
      }
      const address = await this.#access.address(mac, vm);
      if (address) return address;
      if (Date.now() > deadline) throw new Error(`The shared iOS host ${vm} on ${mac.name} has no address.`);
      await this.#sleep(POLL_MS, signal);
    }
  }

  async acquire(box: BoxIdentity, previous: Guest, hooks: AcquireHooks, signal: AbortSignal): Promise<Guest> {
    const ref = slotRefOf(previous)!;
    const mac = this.#access.mac(previous.host);
    if (!mac) throw new Error(`The shared iOS host ${ref.vm} is on Mac ${previous.host ?? "unknown"}, which is not in ${PRODUCT}'s Tart settings.`);
    this.#acquiring.set(ref.vm, (this.#acquiring.get(ref.vm) ?? 0) + 1);
    this.#acquiringBoxes.add(box.boxId);
    this.#order.asked(ref.vm, box.boxId);
    let taken = previous;
    try {
      await hooks.starting();
      const timed = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
        const began = performance.now();
        try {
          return await run();
        } finally {
          hooks.timing(step, Math.round(performance.now() - began));
        }
      };
      const claimed = readPlacement(previous.data).ok && ref.slot !== null;
      const address = claimed && previous.address ? previous.address : await timed("host", () => this.#serving(mac, ref.vm, signal));
      let guest = claimed ? { ...previous, address } : await timed("slot", () => this.#slotFor(mac, ref.vm, address, box, signal));
      this.#order.served(box.boxId);
      taken = guest;
      await hooks.claim(guest);
      const placement = readPlacement(guest.data);
      if (!placement.ok || placement.value.on !== "slot") throw new Error(`Box ${box.name}'s slot could not be read: ${placement.ok ? "no slot" : placement.words}`);
      const { access } = await this.#access.slotAccess(mac, address, slotUserOf(guest));
      await timed("ssh", () => this.#access.waitAnswers(mac, ref.vm, access, Date.now() + SLOT_READY_MS, signal));
      guest = { ...guest, address };
      await hooks.claim(guest);
      return guest;
    } catch (error) {
      if (!signal.aborted && !this.#stopping.signal.aborted) await this.release(taken).catch((cause) => this.#access.logError(`release ${taken.ref} after a failed acquire`, cause));
      throw error;
    } finally {
      this.#order.served(box.boxId);
      this.#acquiringBoxes.delete(box.boxId);
      const left = (this.#acquiring.get(ref.vm) ?? 1) - 1;
      if (left > 0) this.#acquiring.set(ref.vm, left);
      else this.#acquiring.delete(ref.vm);
    }
  }

  async #slotFor(mac: TartHost, vm: string, address: string, box: BoxIdentity, signal: AbortSignal): Promise<Guest> {
    const command = await this.#access.vmCommand(mac, address);
    const deadline = Date.now() + SLOT_READY_MS;
    for (;;) {
      signal.throwIfAborted();
      const status = await this.#status(command, signal);
      const mine = status.claims.find((claim) => claim.install === this.#access.installId && claim.box === box.boxId);
      const line = mine && status.slots.find((slot) => slot.id === mine.slot);
      if (line) {
        const placement = slotPlacement(vm, line.id, line.portBase, status.most);
        if (placement) return this.#slotGuest(mac, vm, address, box.boxId, placement, line.id);
      }
      if (!status.simShmemReady) {
        if (this.#shmemBootWaitLeftMs(vm, status, Date.now()) !== null) {
          await this.#sleep(POLL_MS, signal);
          continue;
        }
        throw new Error(`The simulator preferences shared memory on the shared iOS host ${vm} is not ready for this boot.`);
      }
      if (status.deletingSince !== null) throw new Error(`The shared iOS host ${vm} was being deleted before box ${box.name} got a slot.`);
      if (Date.now() > deadline) throw new Error(`The shared iOS host ${vm} gave box ${box.name} no slot within ${SLOT_READY_MS / 60_000} minutes.`);
      const ready = this.#order.slotFor(vm, box.boxId, status.slots, this.#acquiringBoxes);
      if (ready) {
        this.#order.claiming(box.boxId, ready.id);
        const claimed = await this.#claim(mac, vm, address, command, ready.id, box, status.most, signal).finally(() => this.#order.looking(box.boxId));
        if (!("lost" in claimed)) return claimed;
        continue;
      }
      const promised = status.promises.some((promise) => promise.box === box.boxId);
      if (status.slots.some((slot) => spareMaking(slot, box.boxId))) {
        await this.#sleep(POLL_MS, signal);
        continue;
      }
      if (!promised) {
        const again = await this.#helper(command, "promise", [], claimantInput(this.#claimantOf(box)), 90_000, signal);
        if (again.exitCode === DEVICE_HOST_EXITS.full && this.#order.servesFirst(vm, box.boxId)) {
          await this.#sleep(POLL_MS, signal);
          continue;
        }
        if (again.exitCode !== DEVICE_HOST_EXITS.done) throw new BackendError("no_capacity", `The shared iOS host ${vm} has no room for box ${box.name} now: ${again.stderr.trim()}`);
      }
      this.#order.making(box.boxId);
      const made = await this.#helper(command, "make", [], claimantInput(this.#claimantOf(box)), SLOT_READY_MS, signal).finally(() => this.#order.looking(box.boxId));
      if (made.exitCode === DEVICE_HOST_EXITS.done) continue;
      if (made.exitCode === DEVICE_HOST_EXITS.full || made.exitCode === DEVICE_HOST_EXITS.lost) {
        await this.#sleep(POLL_MS * 2, signal);
        continue;
      }
      throw new Error(`The shared iOS host ${vm} could not make a slot for box ${box.name}: ${made.stderr.trim() || `exit code ${made.exitCode}`}`);
    }
  }

  async release(guest: Guest, signal?: AbortSignal): Promise<{ readonly last: boolean; readonly hostDeleted: boolean }> {
    const ref = slotRefOf(guest)!;
    this.#releasing.set(ref.vm, (this.#releasing.get(ref.vm) ?? 0) + 1);
    try {
      return await this.#release(guest, ref, signal);
    } finally {
      const left = (this.#releasing.get(ref.vm) ?? 1) - 1;
      if (left > 0) this.#releasing.set(ref.vm, left);
      else this.#releasing.delete(ref.vm);
    }
  }

  async #release(guest: Guest, ref: SlotRef, signal?: AbortSignal): Promise<{ readonly last: boolean; readonly hostDeleted: boolean }> {
    const mac = this.#access.mac(guest.host);
    if (!mac) throw new Error(`The shared iOS host ${ref.vm} is on Mac ${guest.host ?? "unknown"}, which is not in ${PRODUCT}'s Tart settings.`);
    const boxId = typeof guest.data?.box === "string" ? guest.data.box : "";
    this.#order.served(boxId);
    const { owner, states } = await this.#ownerOf(ref.vm, signal);
    if (!owner) return { last: false, hostDeleted: false };
    if (owner.phase === "failed") return { last: true, hostDeleted: false };
    if (owner.phase === "starting" && !ref.slot) {
      const said = parseFields((await this.#access.run(mac, hostUnpromiseScript(ref.vm, this.#access.installId, boxId), { signal })).stdout);
      if (said.state === "starting") return { last: !said.left, hostDeleted: false };
    }
    if (!this.#running(states.get(mac.name), ref.vm)) await this.#bootAgain(mac, ref.vm);
    const address = await this.#access.address(mac, ref.vm);
    if (!address) throw new Error(`The shared iOS host ${ref.vm} on ${mac.name} has no address, so box ${boxId}'s slot cannot be released yet.`);
    const command = await this.#access.vmCommand(mac, address);
    const result = ref.slot
      ? await this.#helper(command, "release", [ref.slot], claimantInput({ install: this.#access.installId, box: boxId }), 300_000, signal)
      : await this.#helper(command, "unpromise", [], claimantInput({ install: this.#access.installId, box: boxId }), 90_000, signal);
    if (result.exitCode === DEVICE_HOST_EXITS.notOurs) return { last: false, hostDeleted: false };
    if (result.exitCode !== DEVICE_HOST_EXITS.done) throw new Error(`The shared iOS host ${ref.vm} could not release box ${boxId}'s ${ref.slot ? `slot ${ref.slot}` : "promise"}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    const last = parseFields(result.stdout).last === "yes";
    if (last) await this.#deleteHost(mac, ref.vm, signal);
    return { last, hostDeleted: last };
  }

  async held(states: ReadonlyMap<string, HostState | Error>, signal?: AbortSignal): Promise<HeldGuest[]> {
    const held: HeldGuest[] = [];
    for (const { owner, running, address, status } of await this.#survey(states, signal)) {
      for (const box of owner.promised) if (owner.phase === "starting") held.push({ ...this.#promiseGuest(owner.mac, owner.vm, box), owner: null, power: "running" });
      if (!status) continue;
      for (const promise of status.promises) {
        if (promise.install !== this.#access.installId) continue;
        held.push({ ...this.#promiseGuest(owner.mac, owner.vm, promise.box), owner: null, power: "running" });
      }
      for (const claim of status.claims) {
        if (claim.install !== this.#access.installId) continue;
        const line = status.slots.find((slot) => slot.id === claim.slot);
        const placement = line && slotPlacement(owner.vm, line.id, line.portBase, status.most);
        if (!placement || line.is !== "held") continue;
        held.push({
          ...this.#slotGuest(owner.mac, owner.vm, address, claim.box, placement, claim.slot),
          owner: { boxId: claim.box, threadId: claim.thread ?? "", name: claim.name, kind: claim.kind, createdAt: claim.created, usersMachine: false },
          power: running ? "running" : "stopped",
        });
      }
    }
    return held;
  }

  async power(guest: Guest, signal?: AbortSignal): Promise<PowerState | null> {
    const ref = slotRefOf(guest)!;
    const { owner, states } = await this.#ownerOf(ref.vm, signal);
    if (!owner) return null;
    const state = states.get(owner.mac.name);
    if (!state || state instanceof Error) return "unknown";
    if (!state.vms.some((vm) => vm.name === ref.vm)) return owner.phase === "starting" ? "stopped" : null;
    return this.#running(state, ref.vm) ? "running" : "stopped";
  }

  async stopped(guest: Guest, signal?: AbortSignal): Promise<StopReason | null> {
    const power = await this.power(guest, signal);
    if (power !== "stopped") return null;
    return { reason: `The shared iOS host's VM is not running, as after its Mac restarted. ${PRODUCT} starts the host again, and every box on it comes back.`, crashed: true, at: null };
  }

  async start(guest: Guest, signal?: AbortSignal): Promise<void> {
    const ref = slotRefOf(guest)!;
    const mac = this.#access.mac(guest.host);
    if (!mac) throw new Error(`The shared iOS host ${ref.vm} is on Mac ${guest.host ?? "unknown"}, which is not in ${PRODUCT}'s Tart settings.`);
    const address = await this.#serving(mac, ref.vm, signal ?? this.#stopping.signal);
    const { access } = await this.#access.slotAccess(mac, address, slotUserOf(guest));
    await this.#access.waitAnswers(mac, ref.vm, access, Date.now() + SLOT_READY_MS, signal);
  }

  async transports(guest: Guest): Promise<BoxTransports> {
    const ref = slotRefOf(guest)!;
    const mac = this.#access.mac(guest.host);
    if (!mac) throw new Error(`The shared iOS host ${ref.vm} is on Mac ${guest.host ?? "unknown"}, which is not in ${PRODUCT}'s Tart settings.`);
    const address = (await this.#access.address(mac, ref.vm)) ?? guest.address;
    if (!address) throw new Error(`The shared iOS host ${ref.vm} on ${mac.name} has no address. It may be starting again.`);
    const { command, access } = await this.#access.slotAccess(mac, address, slotUserOf(guest));
    const host = await this.#access.vmCommand(mac, address);
    const box = typeof guest.data?.box === "string" ? guest.data.box : "";
    return {
      command,
      displays: [],
      access: { ssh: access, dockerHost: null },
      ...(ref.slot ? { daemonKeptByHost: slotDaemonKeptByHost(host, ref.slot, this.#claimantOf({ boxId: box }), slotDaemonPortOf(guest)) } : {}),
    };
  }

  async restartDeviceServer(guest: Guest, signal?: AbortSignal): Promise<void> {
    const ref = slotRefOf(guest)!;
    const mac = this.#access.mac(guest.host);
    if (!mac || !ref.slot) return;
    const address = await this.#access.address(mac, ref.vm);
    if (!address) throw new Error(`The shared iOS host ${ref.vm} has no address.`);
    const box = typeof guest.data?.box === "string" ? guest.data.box : "";
    const result = await this.#helper(await this.#access.vmCommand(mac, address), "restart", [ref.slot], claimantInput(this.#claimantOf({ boxId: box })), 60_000, signal);
    if (result.exitCode !== DEVICE_HOST_EXITS.done) throw new Error(`The shared iOS host ${ref.vm} could not start slot ${ref.slot}'s device server again: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }

  async maintain(signal?: AbortSignal): Promise<void> {
    if (!this.#settings.on && !this.#hostsSeen) return;
    const states = await this.#access.states(signal);
    const now = Date.now();
    for (const { owner, running, address, status } of await this.#survey(states, signal)) {
      signal?.throwIfAborted();
      const { mac, vm } = owner;
      try {
        if (this.#starts.has(vm)) continue;
        if (owner.phase === "failed") {
          if (!running || !status || !status.claims.some((claim) => claim.install === this.#access.installId)) await this.#access.deleteVm(mac, vm, signal);
          continue;
        }
        if (owner.phase === "starting") {
          if (now - owner.made < ABANDONED_START_MS || this.#startedElsewhere(owner, now)) continue;
          if (owner.promised.length) void this.#start(mac, vm).catch(() => undefined);
          else await this.#access.deleteVm(mac, vm, signal);
          continue;
        }
        const state = states.get(mac.name);
        if (state && !(state instanceof Error) && !state.vms.some((each) => each.name === vm)) {
          await this.#access.deleteVm(mac, vm, signal);
          continue;
        }
        if (!running) {
          this.#access.log(`Starting shared iOS host ${vm} on ${mac.name} again: its VM is not running, as after its Mac restarted.`);
          void this.#bootAgain(mac, vm).catch((error) => this.#access.logError(`start shared iOS host ${vm} again`, error));
          continue;
        }
        if (!status || !address) continue;
        if (status.deletingSince !== null) {
          if (!this.#releasing.has(vm) && now - status.deletingSince * 1000 >= DELETING_LEFT_MS) await this.#deleteHost(mac, vm, signal);
          continue;
        }
        void this.#keepApp(mac, vm, await this.#access.vmCommand(mac, address), status);
        if (this.#acquiring.has(vm) || this.#handingOver(owner, now)) continue;
        const kept = status.slots.some((slot) => slot.is === "held" || (slot.is === "making" && slot.madeFor !== null)) || status.promises.length > 0;
        if (!kept) await this.#serial(async () => (this.#acquiring.has(vm) ? false : this.#vacate(mac, vm, await this.#access.vmCommand(mac, address), signal)));
      } catch (error) {
        this.#access.logError(`upkeep of shared iOS host ${vm}`, error);
      }
    }
  }

  async #keepApp(mac: TartHost, vm: string, command: SshTransport, status: HostStatus | null): Promise<void> {
    if (this.#appKeeping.has(vm) || this.#stopping.signal.aborted) return;
    this.#appKeeping.add(vm);
    try {
      const signal = this.#stopping.signal;
      const app = await this.#serverApp(signal);
      if (!app || (status?.bbAppKept && status.bbApp === app.digest)) return;
      const tried = this.#appTried.get(vm);
      if (tried?.digest === app.digest && Date.now() - tried.at < APP_TRIED_AGAIN_MS) return;
      this.#appTried.set(vm, { digest: app.digest, at: Date.now() });
      const kept = await keepServerApp(
        app,
        (script) => command.run(script, { timeoutMs: APP_INSTALL_MS, signal, maxOutputBytes: 1 << 16 }),
        (input) => this.#helper(command, "keep-app", [], input, 120_000, signal),
      );
      if (!kept.kept) {
        this.#access.log(`Shared iOS host ${vm} keeps no BB app for its slots, so each slot downloads it: ${kept.why}`);
        return;
      }
      this.#appTried.delete(vm);
      this.#access.log(`Shared iOS host ${vm} on ${mac.name} keeps ${keptAppWords(app, kept)}.`);
    } catch (error) {
      if (!this.#stopping.signal.aborted) this.#access.logError(`keep BB's app on shared iOS host ${vm}`, error);
    } finally {
      this.#appKeeping.delete(vm);
    }
  }

  async #serverApp(signal: AbortSignal): Promise<ServerApp | null> {
    const read = this.#serverAppRead;
    if (read && Date.now() - read.at < SERVER_APP_REUSED_MS) return read.app;
    const app = (await this.#access.serverApp?.(signal).catch(() => null)) ?? null;
    this.#serverAppRead = { app, at: Date.now() };
    return app;
  }

  #startedElsewhere(owner: HostOwner, now: number): boolean {
    return owner.startBy !== null && owner.startBy !== this.#instance && owner.startBeat !== null && now - owner.startBeat * 1000 < START_LIVE_MS;
  }

  #shmemBootWaitLeftMs(vm: string, status: HostStatus, now: number): number | null {
    const fromUptime = status.uptimeSeconds !== null ? SHMEM_BOOT_WAIT_MS - status.uptimeSeconds * 1000 : null;
    const bootedAt = this.#bootedAt.get(vm);
    const fromBoot = bootedAt !== undefined ? SHMEM_BOOT_WAIT_MS - (now - bootedAt) : null;
    const left = Math.max(fromUptime ?? 0, fromBoot ?? 0);
    return left > 0 ? left : null;
  }

  #handingOver(owner: HostOwner, now: number): boolean {
    return owner.handingOverSince !== null && now - owner.handingOverSince * 1000 < HANDING_OVER_MS;
  }

  async doctor(states: ReadonlyMap<string, HostState | Error>, signal?: AbortSignal): Promise<DoctorCheck[]> {
    if (!this.#settings.on) return [];
    const surveyed = await this.#survey(states, signal, this.#doctorHostMs);
    return this.#access.macs().map((mac): DoctorCheck => {
      const here = surveyed.filter((each) => each.owner.mac.name === mac.name);
      const sized = ` A new host here has ${hostSizingWords(this.#hostSizing(mac, states.get(mac.name)))}.`;
      if (!here.length) {
        const why = this.#newHostWhy(mac, states, surveyed.map((each) => each.owner));
        return {
          id: `ios-hosts.${mac.name}`,
          name: `Shared iOS hosts on ${mac.name}`,
          status: why ? "warn" : "ok",
          detail: `${why ? `No shared iOS host runs, and none can start now: ${why}.` : "No shared iOS host runs. One starts when an ios box needs a slot: one asked for with no options, or with shared: true."}${sized}`,
          fix: null,
        };
      }
      const lines = here.map(({ owner, running, status, why }) => {
        if (why) return why;
        if (owner.phase !== "serving") return `${owner.vm}: ${owner.phase}${owner.failure ? `, ${owner.failure}` : ""}${owner.phase === "starting" ? this.#startWords(owner) : ""}, ${owner.promised.length} boxes promised.`;
        if (!running || !status) return `${owner.vm}: its VM is not running.`;
        const count = (is: string) => status.slots.filter((slot) => slot.is === is).length;
        const load = status.slots
          .filter((slot) => slot.is === "held")
          .map((slot) => `slot ${slot.id} (box ${slot.box ?? "?"}): ${slot.cores.toFixed(2)} cores, ${(slot.memoryMiB / 1024).toFixed(1)} GiB${slot.homeMiB !== null ? `, home ${(slot.homeMiB / 1024).toFixed(1)} GiB` : ""}`);
        const build = owner.build && owner.build !== this.#currentBuild(states.get(mac.name)) ? ` On build ${owner.build}, older than the iOS image's, so it lends only while no host on the new build can start.` : "";
        const olderHelper = status.helper < DEVICE_HOST_HELPER_VERSION ? ` Runs helper version ${status.helper}; this ${PRODUCT} needs version ${DEVICE_HOST_HELPER_VERSION}, so it lends no new ios or shared macos slot.` : "";
        const shmemNotReady = status.helper >= DEVICE_HOST_HELPER_VERSION && !status.simShmemReady ? " Its simulator preferences shared memory is not ready for this boot, so it lends no new ios or shared macos slot." : "";
        return `${owner.vm}: ${count("held")} held, ${count("ready")} ready, ${count("making")} making, ${status.sweeping} sweeping, of ${status.most}; ${status.diskGiB ?? "?"} GiB disk free (keeps ${status.diskReserveGiB}), ${status.memoryFreePercent ?? "?"}% memory free.${build}${olderHelper}${shmemNotReady} ${slotAppWords(status)}${load.length ? ` ${load.join("; ")}.` : ""}`;
      });
      const olderHelpers = here.some((each) => each.status && each.status.helper < DEVICE_HOST_HELPER_VERSION);
      const shmemBroken = here.some((each) => each.status && each.status.helper >= DEVICE_HOST_HELPER_VERSION && !each.status.simShmemReady);
      const failing = here.some((each) => each.owner.phase === "failed" || each.why) || olderHelpers || shmemBroken;
      const fixes: string[] = [];
      if (olderHelpers) fixes.push(`Release the boxes on the older shared iOS host so ${PRODUCT} deletes it and starts a fresh host with helper version ${DEVICE_HOST_HELPER_VERSION}.`);
      if (shmemBroken) fixes.push(`Check /var/log/bb-box-device-host.log on the shared iOS host, or release its boxes so ${PRODUCT} deletes it and starts a fresh host.`);
      const fix = fixes.length ? fixes.join(" ") : null;
      return { id: `ios-hosts.${mac.name}`, name: `Shared iOS hosts on ${mac.name}`, status: failing ? "warn" : "ok", detail: `${lines.join(" ")}${sized}`, fix };
    });
  }

  #startWords(owner: HostOwner): string {
    const now = Date.now();
    const made = owner.made ? `, made ${Math.round((now - owner.made) / 1000)} s ago` : "";
    const again = owner.firstStartFailure ? `, on a fresh clone as its first start failed (${owner.firstStartFailure})` : "";
    if (!owner.startBy || owner.startBeat === null) return `${made}${again}, no ${PRODUCT} instance starting it`;
    const by = owner.startBy === this.#instance ? `this ${PRODUCT} instance` : `${PRODUCT} instance ${owner.startBy}`;
    return `${made}${again}, started by ${by}, last heard from ${Math.max(0, Math.round((now - owner.startBeat * 1000) / 1000))} s ago`;
  }

  dispose(): void {
    this.#stopping.abort(new Error(`${PRODUCT} stopped.`));
  }

  async startsLeft(mostMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, mostMs)));
    await Promise.race([Promise.allSettled([...this.#starts.values()]), waited]);
    clearTimeout(timer);
  }
}

export function slotAppWords(status: Pick<HostStatus, "bbApp" | "bbAppKept">): string {
  return status.bbAppKept && status.bbApp ? `Its slots get BB's app build ${status.bbApp.slice(0, 12)} from the host.` : "It keeps no BB app for its slots, so each downloads it as it enrols.";
}

export function slotUserOf(guest: Guest): string {
  const placement = readPlacement(guest.data);
  if (!placement.ok || placement.value.on !== "slot") throw new Error(`Box guest ${guest.ref} holds no slot.`);
  return slotUser(placement.value);
}
