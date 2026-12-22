import type { InstalledPluginState, PluginRpcAccess } from "../src/backends/types.ts";
import {
  PLUGIN_RPC_METHODS,
  type PluginDescribe,
  type PluginDoctorCheck,
  type PluginKind,
  type PluginListState,
  type PluginMachine,
  type PluginSshJump,
} from "../src/backends/plugin/contract.ts";

export const FAKE_HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePluginHostKey000000000000000000000000";
export const FAKE_HOST_CA = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePluginHostCA0000000000000000000000000";
export const FAKE_JUMP_HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePluginJumpKey000000000000000000000000";

export function fakeCertLine(seq: number, keyType: "ssh-ed25519" | "ssh-rsa" = "ssh-ed25519"): string {
  const payload = Buffer.from(`fake-plugin-cert-${seq}-${"x".repeat(24)}`).toString("base64");
  const certType = keyType === "ssh-rsa" ? "ssh-rsa-cert-v01@openssh.com" : "ssh-ed25519-cert-v01@openssh.com";
  return `${certType} ${payload}`;
}

export interface FakePluginCall {
  readonly pluginId: string;
  readonly method: string;
  readonly input: unknown;
}

export interface FakeTicketState {
  readonly ticket: string;
  readonly requestId: string;
  readonly kind: PluginKind;
  readonly size: string;
  readonly publicKey: string;
  readonly reason: string;
  readonly minutes: number;
  pollsLeft: number;
  ref: string | null;
  refused: string | null;
}

export interface FakeMachineRecord {
  readonly ref: string;
  readonly requestId: string;
  readonly kind: PluginKind;
  readonly size: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
  publicKey: string;
  untilMs: number;
  certUntilMs: number | null;
  certText: string | null;
  state: PluginListState;
}

export interface FakePluginProviderOptions {
  readonly pluginId?: string;
  readonly describe?: Partial<PluginDescribe>;
  readonly now?: () => number;
  readonly waitPolls?: number;
  readonly waitNote?: string;
  readonly useCertificates?: boolean;
  readonly certLifeMs?: number;
  readonly useHostAuthority?: boolean;
  readonly jump?: PluginSshJump;
  readonly doctorChecks?: readonly PluginDoctorCheck[];
  readonly installed?: InstalledPluginState | null;
}

export class FakePluginProvider {
  readonly pluginId: string;
  readonly calls: FakePluginCall[] = [];
  readonly tickets = new Map<string, FakeTicketState>();
  readonly ticketByRequest = new Map<string, string>();
  readonly machines = new Map<string, FakeMachineRecord>();
  describePayload: unknown;
  doctorChecks: PluginDoctorCheck[];
  installed: InstalledPluginState | null;
  waitPolls: number;
  waitNote: string | undefined;
  useCertificates: boolean;
  certLifeMs: number;
  useHostAuthority: boolean;
  jump: PluginSshJump | undefined;
  nextAcquireRefusal: string | null = null;
  nextPollRefusal: string | null = null;
  nextExtendRefusal: string | null = null;
  nextRenewRefusal: string | null = null;
  readonly overrides = new Map<string, (input: unknown) => unknown>();
  readonly #now: () => number;
  #ticketSeq = 0;
  #machineSeq = 0;
  #certSeq = 0;

  constructor(options: FakePluginProviderOptions = {}) {
    this.pluginId = options.pluginId ?? "fake-provider";
    this.#now = options.now ?? Date.now;
    this.waitPolls = options.waitPolls ?? 0;
    this.waitNote = options.waitNote;
    this.useCertificates = options.useCertificates ?? false;
    this.certLifeMs = options.certLifeMs ?? 30 * 60_000;
    this.useHostAuthority = options.useHostAuthority ?? false;
    this.jump = options.jump;
    this.describePayload = {
      contract: 1,
      label: "Fake farm",
      kinds: [
        {
          kind: "linux",
          sizes: [
            { name: "small", cpus: 2, memoryGiB: 4, diskGiB: 20 },
            { name: "medium", cpus: 4, memoryGiB: 8, diskGiB: 40 },
            { name: "large", cpus: 8, memoryGiB: 16, diskGiB: 80 },
          ],
        },
        {
          kind: "macos",
          sizes: [
            { name: "mac-small", cpus: 4, memoryGiB: 8, diskGiB: 80 },
            { name: "mac-large", cpus: 8, memoryGiB: 16, diskGiB: 120 },
          ],
        },
        {
          kind: "macos-desktop",
          sizes: [
            { name: "mac-small", cpus: 4, memoryGiB: 8, diskGiB: 80 },
            { name: "mac-large", cpus: 8, memoryGiB: 16, diskGiB: 120 },
          ],
        },
      ],
      keyTypes: ["ssh-ed25519", "ssh-rsa"],
      grants: "tcc",
      maxMinutes: 180,
      ...options.describe,
    };
    this.doctorChecks = [...(options.doctorChecks ?? [{ id: "queue", name: "Queue", status: "ok", detail: "Queue is reachable with 0 waiting." }])];
    this.installed =
      options.installed !== undefined
        ? options.installed
        : { id: this.pluginId, name: "Fake provider", enabled: true, status: "running", statusDetail: null };
  }

  get rpc(): PluginRpcAccess {
    return {
      call: async (pluginId, method, input, signal) => {
        signal?.throwIfAborted();
        this.calls.push({ pluginId, method, input });
        if (pluginId !== this.pluginId) {
          throw Object.assign(new Error(`plugin "${pluginId}" not found`), { code: "plugin_not_found" });
        }
        if (!this.installed) {
          throw Object.assign(new Error(`plugin "${pluginId}" not found`), { code: "plugin_not_found" });
        }
        if (!this.installed.enabled || this.installed.status !== "running") {
          throw Object.assign(new Error(`plugin "${pluginId}" is not running`), { code: "plugin_not_running" });
        }
        const override = this.overrides.get(method);
        const pending = Promise.resolve().then(() => (override ? override(input) : this.#handle(method, input)));
        if (!signal) return pending;
        return await new Promise((resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? new Error("aborted"));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          pending.then(
            (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            (error) => {
              signal.removeEventListener("abort", onAbort);
              reject(error);
            },
          );
        });
      },
      plugin: async (pluginId) => (pluginId === this.pluginId ? this.installed : null),
    };
  }

  restart(): void {
    this.tickets.clear();
    this.ticketByRequest.clear();
  }

  injectMachine(options: { readonly ref: string; readonly requestId: string; readonly kind?: PluginKind; readonly size?: string; readonly untilMs?: number }): FakeMachineRecord {
    const record: FakeMachineRecord = {
      ref: options.ref,
      requestId: options.requestId,
      kind: options.kind ?? "linux",
      size: options.size ?? "small",
      name: options.ref,
      host: `192.0.2.${100 + (++this.#machineSeq % 150)}`,
      port: 22,
      user: "box",
      publicKey: "ssh-ed25519 AAAA",
      untilMs: options.untilMs ?? this.#now() + 60 * 60_000,
      certUntilMs: null,
      certText: null,
      state: "ready",
    };
    this.machines.set(record.ref, record);
    return record;
  }

  #machineDto(record: FakeMachineRecord): PluginMachine {
    return {
      ref: record.ref,
      name: record.name,
      until: new Date(record.untilMs).toISOString(),
      ssh: {
        host: record.host,
        port: record.port,
        user: record.user,
        hostKeys: this.useHostAuthority ? [] : [FAKE_HOST_KEY],
        ...(this.useHostAuthority ? { hostAuthorities: [FAKE_HOST_CA] } : {}),
        ...(record.certText && record.certUntilMs !== null ? { certificate: { text: record.certText, until: new Date(record.certUntilMs).toISOString() } } : {}),
        ...(this.jump ? { jump: this.jump } : {}),
      },
    };
  }

  #handle(method: string, input: unknown): unknown {
    if (method === PLUGIN_RPC_METHODS.describe) return structuredClone(this.describePayload);
    if (method === PLUGIN_RPC_METHODS.doctor) return { checks: structuredClone(this.doctorChecks) };
    if (method === PLUGIN_RPC_METHODS.list) {
      return {
        machines: [...this.machines.values()].map((machine) => ({
          ref: machine.ref,
          requestId: machine.requestId,
          kind: machine.kind,
          size: machine.size,
          until: new Date(machine.untilMs).toISOString(),
          state: machine.state,
        })),
      };
    }
    if (method === PLUGIN_RPC_METHODS.acquire) {
      const req = input as { requestId: string; kind: PluginKind; size: string; publicKey: string; reason: string; minutes: number };
      const listedTypes = Array.isArray((this.describePayload as { keyTypes?: unknown }).keyTypes)
        ? ((this.describePayload as { keyTypes: string[] }).keyTypes)
        : [];
      const keyParts = req.publicKey.split(" ");
      if (keyParts.length !== 2 || (listedTypes.length > 0 && !listedTypes.includes(keyParts[0]!))) {
        return { refused: `Unsupported public key format or type: ${keyParts[0] ?? ""}` };
      }
      if (this.nextAcquireRefusal !== null) {
        const refused = this.nextAcquireRefusal;
        this.nextAcquireRefusal = null;
        return { refused };
      }
      const existingTicket = this.ticketByRequest.get(req.requestId);
      if (existingTicket && this.tickets.has(existingTicket)) return { ticket: existingTicket };
      const existingMachine = [...this.machines.values()].find((machine) => machine.requestId === req.requestId);
      const ticket = `tkt-${++this.#ticketSeq}`;
      const state: FakeTicketState = {
        ticket,
        requestId: req.requestId,
        kind: req.kind,
        size: req.size,
        publicKey: req.publicKey,
        reason: req.reason,
        minutes: req.minutes,
        pollsLeft: existingMachine ? 0 : this.waitPolls,
        ref: existingMachine?.ref ?? null,
        refused: null,
      };
      this.tickets.set(ticket, state);
      this.ticketByRequest.set(req.requestId, ticket);
      return { ticket };
    }
    if (method === PLUGIN_RPC_METHODS.poll) {
      const { ticket } = input as { ticket: string };
      const state = this.tickets.get(ticket);
      if (!state) return { state: "unknown" };
      if (state.refused !== null) return { state: "refused", reason: state.refused };
      if (this.nextPollRefusal !== null) {
        state.refused = this.nextPollRefusal;
        this.nextPollRefusal = null;
        return { state: "refused", reason: state.refused };
      }
      if (state.pollsLeft > 0) {
        const ahead = state.pollsLeft;
        state.pollsLeft--;
        return { state: "waiting", ahead, ...(this.waitNote !== undefined ? { note: this.waitNote } : {}) };
      }
      if (!state.ref) {
        const seq = ++this.#machineSeq;
        const ref = `vm-${seq}`;
        const maxMinutes = typeof (this.describePayload as { maxMinutes?: number }).maxMinutes === "number" ? (this.describePayload as { maxMinutes: number }).maxMinutes : 180;
        const leaseMs = Math.min(state.minutes, maxMinutes) * 60_000;
        const untilMs = this.#now() + leaseMs;
        const certUntilMs = this.useCertificates ? Math.min(untilMs, this.#now() + this.certLifeMs) : null;
        const keyType = state.publicKey.startsWith("ssh-rsa ") ? "ssh-rsa" : "ssh-ed25519";
        const certText = this.useCertificates ? fakeCertLine(++this.#certSeq, keyType) : null;
        const machine: FakeMachineRecord = {
          ref,
          requestId: state.requestId,
          kind: state.kind,
          size: state.size,
          name: `farm-${seq}`,
          host: `192.0.2.${10 + (seq % 200)}`,
          port: 22,
          user: "box",
          publicKey: state.publicKey,
          untilMs,
          certUntilMs,
          certText,
          state: "ready",
        };
        this.machines.set(ref, machine);
        state.ref = ref;
      }
      const machine = this.machines.get(state.ref);
      if (!machine) return { state: "unknown" };
      return { state: "ready", machine: this.#machineDto(machine) };
    }
    if (method === PLUGIN_RPC_METHODS.cancel) {
      const { ticket } = input as { ticket: string };
      const state = this.tickets.get(ticket);
      if (state) {
        if (state.ref) this.machines.delete(state.ref);
        this.tickets.delete(ticket);
        this.ticketByRequest.delete(state.requestId);
      }
      return {};
    }
    if (method === PLUGIN_RPC_METHODS.renew) {
      const { ref, publicKey } = input as { ref: string; publicKey: string };
      const listedTypes = Array.isArray((this.describePayload as { keyTypes?: unknown }).keyTypes)
        ? ((this.describePayload as { keyTypes: string[] }).keyTypes)
        : [];
      const keyParts = publicKey.split(" ");
      if (keyParts.length !== 2 || (listedTypes.length > 0 && !listedTypes.includes(keyParts[0]!))) {
        return { refused: `Unsupported public key format or type: ${keyParts[0] ?? ""}` };
      }
      if (this.nextRenewRefusal !== null) {
        const refused = this.nextRenewRefusal;
        this.nextRenewRefusal = null;
        return { refused };
      }
      const machine = this.machines.get(ref);
      if (!machine) return { refused: `Machine ${ref} no longer exists.` };
      machine.publicKey = publicKey;
      const keyType = publicKey.startsWith("ssh-rsa ") ? "ssh-rsa" : "ssh-ed25519";
      machine.certText = fakeCertLine(++this.#certSeq, keyType);
      machine.certUntilMs = Math.min(machine.untilMs, this.#now() + this.certLifeMs);
      return { machine: this.#machineDto(machine) };
    }
    if (method === PLUGIN_RPC_METHODS.extend) {
      const { ref, minutes } = input as { ref: string; minutes: number };
      if (this.nextExtendRefusal !== null) {
        const refused = this.nextExtendRefusal;
        this.nextExtendRefusal = null;
        return { refused };
      }
      const machine = this.machines.get(ref);
      if (!machine) return { refused: `Machine ${ref} no longer exists.` };
      const maxMinutes = typeof (this.describePayload as { maxMinutes?: number }).maxMinutes === "number" ? (this.describePayload as { maxMinutes: number }).maxMinutes : 180;
      const grantedMs = Math.min(minutes, maxMinutes) * 60_000;
      machine.untilMs = this.#now() + grantedMs;
      return { until: new Date(machine.untilMs).toISOString() };
    }
    if (method === PLUGIN_RPC_METHODS.release) {
      const { ref } = input as { ref: string };
      const machine = this.machines.get(ref);
      if (machine) {
        this.machines.delete(ref);
        const ticket = this.ticketByRequest.get(machine.requestId);
        if (ticket) {
          this.tickets.delete(ticket);
          this.ticketByRequest.delete(machine.requestId);
        }
      }
      return {};
    }
    throw new Error(`unknown method ${method}`);
  }
}
