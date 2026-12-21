import { isIP } from "node:net";

export const PLUGIN_CONTRACT_VERSION = 1;
export const PLUGIN_RPC_PREFIX = "bbBox.v1.";

export const PLUGIN_RPC_METHODS = {
  describe: `${PLUGIN_RPC_PREFIX}describe`,
  acquire: `${PLUGIN_RPC_PREFIX}acquire`,
  poll: `${PLUGIN_RPC_PREFIX}poll`,
  cancel: `${PLUGIN_RPC_PREFIX}cancel`,
  renew: `${PLUGIN_RPC_PREFIX}renew`,
  extend: `${PLUGIN_RPC_PREFIX}extend`,
  release: `${PLUGIN_RPC_PREFIX}release`,
  list: `${PLUGIN_RPC_PREFIX}list`,
  doctor: `${PLUGIN_RPC_PREFIX}doctor`,
} as const;

export const PLUGIN_SUPPORTED_KINDS = ["linux", "linux-arm64", "macos", "macos-desktop"] as const;
export type PluginKind = (typeof PLUGIN_SUPPORTED_KINDS)[number];

export const PLUGIN_SUPPORTED_KEY_TYPES = ["ssh-ed25519", "ssh-rsa"] as const;
export type PluginKeyType = (typeof PLUGIN_SUPPORTED_KEY_TYPES)[number];

export function pickPluginKeyType(keyTypes: readonly string[]): PluginKeyType | null {
  for (const keyType of keyTypes) {
    if ((PLUGIN_SUPPORTED_KEY_TYPES as readonly string[]).includes(keyType)) {
      return keyType as PluginKeyType;
    }
  }
  return null;
}

export const PLUGIN_GRANT_MODES = ["tcc", "none"] as const;
export type PluginGrantMode = (typeof PLUGIN_GRANT_MODES)[number];

export const PLUGIN_LIST_STATES = ["starting", "ready", "ending"] as const;
export type PluginListState = (typeof PLUGIN_LIST_STATES)[number];

export const PLUGIN_DOCTOR_STATUSES = ["ok", "warn", "fail"] as const;
export type PluginDoctorStatus = (typeof PLUGIN_DOCTOR_STATUSES)[number];

export interface PluginSizeOffer {
  readonly name: string;
  readonly cpus: number;
  readonly memoryGiB: number;
  readonly diskGiB?: number;
}

export interface PluginKindOffer {
  readonly kind: PluginKind;
  readonly sizes: readonly PluginSizeOffer[];
}

export interface PluginDescribe {
  readonly contract: 1;
  readonly label: string;
  readonly kinds: readonly PluginKindOffer[];
  readonly keyTypes: readonly string[];
  readonly grants: PluginGrantMode;
  readonly maxMinutes?: number;
}

export interface PluginSshJump {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly hostKeys: readonly string[];
  readonly hostAuthorities?: readonly string[];
}

export interface PluginSshCertificate {
  readonly text: string;
  readonly until: string;
}

export interface PluginSsh {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly hostKeys: readonly string[];
  readonly hostAuthorities?: readonly string[];
  readonly certificate?: PluginSshCertificate;
  readonly jump?: PluginSshJump;
}

export interface PluginMachine {
  readonly ref: string;
  readonly name: string;
  readonly until: string;
  readonly ssh: PluginSsh;
}

export type PluginAcquireResult = { readonly ticket: string } | { readonly refused: string };

export type PluginPollResult =
  | { readonly state: "waiting"; readonly ahead?: number; readonly note?: string }
  | { readonly state: "ready"; readonly machine: PluginMachine }
  | { readonly state: "refused"; readonly reason: string }
  | { readonly state: "unknown" };

export type PluginRenewResult = { readonly machine: PluginMachine } | { readonly refused: string };
export type PluginExtendResult = { readonly until: string } | { readonly refused: string };

export interface PluginListedMachine {
  readonly ref: string;
  readonly requestId: string;
  readonly kind: PluginKind;
  readonly size: string;
  readonly until: string;
  readonly state: PluginListState;
}

export interface PluginListResult {
  readonly machines: readonly PluginListedMachine[];
}

export interface PluginDoctorCheck {
  readonly id: string;
  readonly name: string;
  readonly status: PluginDoctorStatus;
  readonly detail: string;
}

export interface PluginDoctorResult {
  readonly checks: readonly PluginDoctorCheck[];
}

export interface ContractMethodDoc {
  readonly method: string;
  readonly input: string;
  readonly output: string;
  readonly does: string;
}

export const PROVIDER_PLUGIN_CONTRACT_METHODS: readonly ContractMethodDoc[] = [
  {
    method: PLUGIN_RPC_METHODS.describe,
    input: "`null`",
    output: "`{ contract: 1, label, kinds: [{ kind, sizes: [{ name, cpus, memoryGiB, diskGiB? }] }], keyTypes: (\"ssh-ed25519\" | \"ssh-rsa\")[], grants: \"tcc\" | \"none\", maxMinutes? }`",
    does: "Declares contract version 1, the provider's display label, offered kinds and sizes (each with positive whole cpus and memoryGiB), preferred SSH key types in order, whether macOS guests allow TCC writes, and optional longest lease in minutes (at least 30).",
  },
  {
    method: PLUGIN_RPC_METHODS.acquire,
    input: "`{ requestId, kind, size, publicKey, reason, minutes }`",
    output: "`{ ticket }` or `{ refused }`",
    does: "Starts a non-blocking machine request keyed by `requestId` for an OpenSSH `publicKey` (`ssh-ed25519` or 3072-bit `ssh-rsa`, without comment) of a listed key type, a human-readable `reason` (at most 200 characters), and a lease of at least 30 minutes, returning a queue ticket or a final refusal.",
  },
  {
    method: PLUGIN_RPC_METHODS.poll,
    input: "`{ ticket }`",
    output: "`{ state: \"waiting\", ahead?, note? }`, `{ state: \"ready\", machine }`, `{ state: \"refused\", reason }`, or `{ state: \"unknown\" }`",
    does: "Reports a ticket's queue status (`note` is shown to people only), delivers the ready machine, reports a final refusal, or returns `unknown` after a provider restart.",
  },
  {
    method: PLUGIN_RPC_METHODS.cancel,
    input: "`{ ticket }`",
    output: "`{}`",
    does: "Cancels a ticket when the wait limit passes or an acquire stops, releasing any machine that became ready. Answers exactly `{}`; safe to repeat; an unknown ticket is not an error.",
  },
  {
    method: PLUGIN_RPC_METHODS.renew,
    input: "`{ ref, publicKey }`",
    output: "`{ machine }` or `{ refused }`",
    does: "Issues a fresh SSH user certificate (valid for at least 10 minutes from when it is sent, or until `machine.until` when sooner; bb-box allows 60 seconds for transit and clock skew) for `publicKey` (of a listed key type, without comment) on an existing machine before the current certificate expires. `machine.ref` must match the requested `ref`.",
  },
  {
    method: PLUGIN_RPC_METHODS.extend,
    input: "`{ ref, minutes }`",
    output: "`{ until }` or `{ refused }`",
    does: "Extends a machine's lease from now, returning the new ISO 8601 end time with timezone.",
  },
  {
    method: PLUGIN_RPC_METHODS.release,
    input: "`{ ref }`",
    output: "`{}`",
    does: "Releases a machine. Answers exactly `{}`; safe to repeat; an unknown `ref` is not an error.",
  },
  {
    method: PLUGIN_RPC_METHODS.list,
    input: "`null`",
    output: "`{ machines: [{ ref, requestId, kind, size, until, state }] }`",
    does: "Lists every machine this provider created for BB Box, including ones whose ticket has not yet been seen ready.",
  },
  {
    method: PLUGIN_RPC_METHODS.doctor,
    input: "`null`",
    output: "`{ checks: [{ id, name, status: \"ok\" | \"warn\" | \"fail\", detail }] }`",
    does: "Reports the provider's own health checks, shown under the plugin backend's checks in `bb box doctor`.",
  },
];

export class PluginContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginContractError";
  }
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const SSH_UNSAFE = /[\x00-\x1f\x7f'"\\#]/;
const WHITESPACE = /\s/;
const SIZE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const USER_PATTERN = /^[a-z_][a-z0-9_.-]{0,31}$/;
const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DNS_HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const KEY_TYPE_PATTERN = /^[a-z0-9][a-z0-9@._-]{0,63}$/;
const CERT_TYPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}-cert-v01@openssh\.com$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]{4,}={0,2}$/;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;

const MAX_REASON_LENGTH = 500;
const MAX_NOTE_LENGTH = 500;
const MAX_LABEL_LENGTH = 64;
const MAX_NAME_LENGTH = 64;
const MAX_TICKET_LENGTH = 256;
const MAX_DETAIL_LENGTH = 1000;
const MAX_CHECK_NAME_LENGTH = 128;
const MAX_KEY_LINE_LENGTH = 16_384;
const MAX_CERT_LINE_LENGTH = 32_768;
export const MIN_PROVIDER_LEASE_MINUTES = 30;
export const MAX_PROVIDER_LEASE_MINUTES = 525_600;

function fail(path: string, detail: string): never {
  throw new PluginContractError(`Invalid provider response at ${path}: ${detail}`);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "expected an object.");
  }
  return value as Record<string, unknown>;
}

function asPlainText(value: unknown, path: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string") fail(path, "expected a string.");
  if (CONTROL_CHARS.test(value)) fail(path, "contains control characters or line breaks.");
  if (!allowEmpty && value.trim().length === 0) fail(path, "must not be empty.");
  if (value.length > maxLength) fail(path, `exceeds ${maxLength} characters.`);
  return value;
}

function asReason(value: unknown, path: string): string {
  return asPlainText(value, path, MAX_REASON_LENGTH, false);
}

function asIsoTime(value: unknown, path: string): { readonly text: string; readonly ms: number } {
  if (typeof value !== "string" || !ISO_WITH_ZONE.test(value)) {
    fail(path, "expected an ISO 8601 timestamp with a timezone.");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) fail(path, "timestamp is not a valid date.");
  return { text: value, ms };
}

function asKind(value: unknown, path: string): PluginKind {
  if (typeof value !== "string" || !(PLUGIN_SUPPORTED_KINDS as readonly string[]).includes(value)) {
    fail(path, `expected one of ${PLUGIN_SUPPORTED_KINDS.join(", ")}.`);
  }
  return value as PluginKind;
}

function asPositiveWholeNumber(value: unknown, path: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    fail(path, `expected a positive whole number from 1 to ${max}.`);
  }
  return value;
}

function asHost(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 253) {
    fail(path, "expected a host name or IP address.");
  }
  if (SSH_UNSAFE.test(value) || WHITESPACE.test(value) || value.startsWith("-") || value.includes("%")) {
    fail(path, "contains disallowed characters for an SSH host.");
  }
  if (isIP(value) === 0 && !DNS_HOST_PATTERN.test(value)) {
    fail(path, "expected a valid DNS host name or IP address.");
  }
  return value;
}

function asPort(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
    fail(path, "expected an integer port from 1 to 65535.");
  }
  return value;
}

function asUser(value: unknown, path: string): string {
  if (typeof value !== "string" || SSH_UNSAFE.test(value) || !USER_PATTERN.test(value)) {
    fail(path, "expected a valid SSH user matching [a-z_][a-z0-9_.-]{0,31}.");
  }
  return value;
}

function asPublicKeyLine(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_LINE_LENGTH) {
    fail(path, "expected an OpenSSH public key line.");
  }
  if (SSH_UNSAFE.test(value)) fail(path, "contains disallowed characters for known_hosts.");
  const parts = value.split(" ");
  if (parts.length !== 2) fail(path, 'expected "<type> <base64>" with one space.');
  const [type, key] = parts as [string, string];
  if (!KEY_TYPE_PATTERN.test(type) || !BASE64_PATTERN.test(key)) {
    fail(path, 'expected "<type> <base64>" OpenSSH public key.');
  }
  return value;
}

function asPublicKeyList(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) fail(path, "expected an array of OpenSSH public key lines.");
  return value.map((item, index) => asPublicKeyLine(item, `${path}[${index}]`));
}

function asOptionalPublicKeyList(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  return asPublicKeyList(value, path);
}

function asCertificateLine(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CERT_LINE_LENGTH) {
    fail(path, "expected an OpenSSH user certificate line.");
  }
  if (SSH_UNSAFE.test(value)) fail(path, "contains disallowed characters for an SSH certificate.");
  const parts = value.split(" ");
  if (parts.length < 2 || parts.length > 3) fail(path, 'expected "<cert-type> <base64>" OpenSSH certificate line.');
  const [type, data, comment] = parts as [string, string, string | undefined];
  if (!CERT_TYPE_PATTERN.test(type) || !BASE64_PATTERN.test(data)) {
    fail(path, "expected a valid OpenSSH user certificate type and base64 payload.");
  }
  if (comment !== undefined && (comment.length === 0 || WHITESPACE.test(comment))) {
    fail(path, "certificate comment must not contain spaces or be empty.");
  }
  return value;
}

function parseJump(raw: unknown, path: string): PluginSshJump {
  const obj = asObject(raw, path);
  const host = asHost(obj.host, `${path}.host`);
  const port = asPort(obj.port, `${path}.port`);
  const user = asUser(obj.user, `${path}.user`);
  const hostKeys = asPublicKeyList(obj.hostKeys, `${path}.hostKeys`);
  const hostAuthorities = asOptionalPublicKeyList(obj.hostAuthorities, `${path}.hostAuthorities`);
  return { host, port, user, hostKeys, ...(hostAuthorities !== undefined ? { hostAuthorities } : {}) };
}

export function parseMachine(raw: unknown, path = "machine"): PluginMachine {
  const obj = asObject(raw, path);
  if (typeof obj.ref !== "string" || !REF_PATTERN.test(obj.ref)) {
    fail(`${path}.ref`, "expected an ID matching [A-Za-z0-9._:-]{1,128}.");
  }
  const name = asPlainText(obj.name, `${path}.name`, MAX_NAME_LENGTH, false);
  const until = asIsoTime(obj.until, `${path}.until`);

  const sshPath = `${path}.ssh`;
  const sshObj = asObject(obj.ssh, sshPath);
  const host = asHost(sshObj.host, `${sshPath}.host`);
  const port = asPort(sshObj.port, `${sshPath}.port`);
  const user = asUser(sshObj.user, `${sshPath}.user`);
  const hostKeys = asPublicKeyList(sshObj.hostKeys, `${sshPath}.hostKeys`);
  const hostAuthorities = asOptionalPublicKeyList(sshObj.hostAuthorities, `${sshPath}.hostAuthorities`);
  if (hostKeys.length === 0 && (hostAuthorities?.length ?? 0) === 0) {
    fail(sshPath, "requires at least one hostKey or hostAuthority.");
  }

  let certificate: PluginSshCertificate | undefined;
  if (sshObj.certificate !== undefined) {
    const certPath = `${sshPath}.certificate`;
    const certObj = asObject(sshObj.certificate, certPath);
    const text = asCertificateLine(certObj.text, `${certPath}.text`);
    const certUntil = asIsoTime(certObj.until, `${certPath}.until`);
    if (certUntil.ms > until.ms) {
      fail(`${certPath}.until`, "certificate.until must not exceed machine.until.");
    }
    certificate = { text, until: certUntil.text };
  }

  const jump = sshObj.jump !== undefined ? parseJump(sshObj.jump, `${sshPath}.jump`) : undefined;

  return {
    ref: obj.ref,
    name,
    until: until.text,
    ssh: {
      host,
      port,
      user,
      hostKeys,
      ...(hostAuthorities !== undefined ? { hostAuthorities } : {}),
      ...(certificate !== undefined ? { certificate } : {}),
      ...(jump !== undefined ? { jump } : {}),
    },
  };
}

export function parseDescribe(raw: unknown): PluginDescribe {
  const obj = asObject(raw, "describe");
  if (obj.contract !== PLUGIN_CONTRACT_VERSION) {
    fail("describe.contract", `unsupported contract version ${String(obj.contract)}; expected ${PLUGIN_CONTRACT_VERSION}.`);
  }
  const label = asPlainText(obj.label, "describe.label", MAX_LABEL_LENGTH, false);
  if (!Array.isArray(obj.kinds)) fail("describe.kinds", "expected an array.");
  const seenKinds = new Set<PluginKind>();
  const kinds: PluginKindOffer[] = obj.kinds.map((entry, index) => {
    const kindPath = `describe.kinds[${index}]`;
    const kindObj = asObject(entry, kindPath);
    const kind = asKind(kindObj.kind, `${kindPath}.kind`);
    if (seenKinds.has(kind)) fail(`${kindPath}.kind`, `duplicate kind "${kind}".`);
    seenKinds.add(kind);
    if (!Array.isArray(kindObj.sizes) || kindObj.sizes.length === 0) {
      fail(`${kindPath}.sizes`, "expected a non-empty array of sizes.");
    }
    const seenSizes = new Set<string>();
    const sizes: PluginSizeOffer[] = kindObj.sizes.map((sizeEntry, sizeIndex) => {
      const sizePath = `${kindPath}.sizes[${sizeIndex}]`;
      const sizeObj = asObject(sizeEntry, sizePath);
      if (typeof sizeObj.name !== "string" || !SIZE_NAME.test(sizeObj.name)) {
        fail(`${sizePath}.name`, "expected a size name matching [a-z0-9][a-z0-9-]{0,31}.");
      }
      if (seenSizes.has(sizeObj.name)) fail(`${sizePath}.name`, `duplicate size "${sizeObj.name}".`);
      seenSizes.add(sizeObj.name);
      const cpus = asPositiveWholeNumber(sizeObj.cpus, `${sizePath}.cpus`, 1024);
      const memoryGiB = asPositiveWholeNumber(sizeObj.memoryGiB, `${sizePath}.memoryGiB`, 16_384);
      const diskGiB = sizeObj.diskGiB !== undefined ? asPositiveWholeNumber(sizeObj.diskGiB, `${sizePath}.diskGiB`, 65_536) : undefined;
      return {
        name: sizeObj.name,
        cpus,
        memoryGiB,
        ...(diskGiB !== undefined ? { diskGiB } : {}),
      };
    });
    return { kind, sizes };
  });
  if (!Array.isArray(obj.keyTypes) || obj.keyTypes.length === 0) {
    fail("describe.keyTypes", "expected a non-empty array of SSH key types.");
  }
  const keyTypes: string[] = obj.keyTypes.map((entry, index) => {
    const entryPath = `describe.keyTypes[${index}]`;
    if (typeof entry !== "string" || !KEY_TYPE_PATTERN.test(entry)) {
      fail(entryPath, "expected an SSH key type name.");
    }
    return entry;
  });
  if (!pickPluginKeyType(keyTypes)) {
    fail("describe.keyTypes", `contains no supported key type; expected one of ${PLUGIN_SUPPORTED_KEY_TYPES.join(", ")}.`);
  }
  if (typeof obj.grants !== "string" || !(PLUGIN_GRANT_MODES as readonly string[]).includes(obj.grants)) {
    fail("describe.grants", 'expected "tcc" or "none".');
  }
  let maxMinutes: number | undefined;
  if (obj.maxMinutes !== undefined) {
    if (
      typeof obj.maxMinutes !== "number" ||
      !Number.isInteger(obj.maxMinutes) ||
      obj.maxMinutes < MIN_PROVIDER_LEASE_MINUTES ||
      obj.maxMinutes > MAX_PROVIDER_LEASE_MINUTES
    ) {
      fail("describe.maxMinutes", `expected a whole number of minutes from ${MIN_PROVIDER_LEASE_MINUTES} to ${MAX_PROVIDER_LEASE_MINUTES}.`);
    }
    maxMinutes = obj.maxMinutes;
  }
  return {
    contract: 1,
    label,
    kinds,
    keyTypes,
    grants: obj.grants as PluginGrantMode,
    ...(maxMinutes !== undefined ? { maxMinutes } : {}),
  };
}

export function parseAcquire(raw: unknown): PluginAcquireResult {
  const obj = asObject(raw, "acquire");
  const hasTicket = obj.ticket !== undefined;
  const hasRefused = obj.refused !== undefined;
  if (hasTicket === hasRefused) {
    fail("acquire", "expected either ticket or refused.");
  }
  if (hasRefused) return { refused: asReason(obj.refused, "acquire.refused") };
  if (typeof obj.ticket !== "string" || obj.ticket.length === 0 || obj.ticket.length > MAX_TICKET_LENGTH || CONTROL_CHARS.test(obj.ticket) || WHITESPACE.test(obj.ticket)) {
    fail("acquire.ticket", "expected a non-empty ticket string without spaces or control characters.");
  }
  return { ticket: obj.ticket };
}

export function parsePoll(raw: unknown): PluginPollResult {
  const obj = asObject(raw, "poll");
  if (obj.state === "unknown") return { state: "unknown" };
  if (obj.state === "refused") return { state: "refused", reason: asReason(obj.reason, "poll.reason") };
  if (obj.state === "ready") return { state: "ready", machine: parseMachine(obj.machine, "poll.machine") };
  if (obj.state === "waiting") {
    let ahead: number | undefined;
    if (obj.ahead !== undefined) {
      if (typeof obj.ahead !== "number" || !Number.isInteger(obj.ahead) || obj.ahead < 0) {
        fail("poll.ahead", "expected a non-negative integer.");
      }
      ahead = obj.ahead;
    }
    const note = obj.note !== undefined ? asPlainText(obj.note, "poll.note", MAX_NOTE_LENGTH, true) : undefined;
    return { state: "waiting", ...(ahead !== undefined ? { ahead } : {}), ...(note !== undefined ? { note } : {}) };
  }
  fail("poll.state", 'expected "waiting", "ready", "refused" or "unknown".');
}

function asEmptyObject(raw: unknown, path: string): Record<string, never> {
  const obj = asObject(raw, path);
  if (Object.keys(obj).length > 0) fail(path, "expected an empty object.");
  return {};
}

export function parseCancel(raw: unknown): Record<string, never> {
  return asEmptyObject(raw, "cancel");
}

export function parseRenew(raw: unknown): PluginRenewResult {
  const obj = asObject(raw, "renew");
  const hasMachine = obj.machine !== undefined;
  const hasRefused = obj.refused !== undefined;
  if (hasMachine === hasRefused) fail("renew", "expected either machine or refused.");
  if (hasRefused) return { refused: asReason(obj.refused, "renew.refused") };
  return { machine: parseMachine(obj.machine, "renew.machine") };
}

export function parseExtend(raw: unknown): PluginExtendResult {
  const obj = asObject(raw, "extend");
  const hasUntil = obj.until !== undefined;
  const hasRefused = obj.refused !== undefined;
  if (hasUntil === hasRefused) fail("extend", "expected either until or refused.");
  if (hasRefused) return { refused: asReason(obj.refused, "extend.refused") };
  return { until: asIsoTime(obj.until, "extend.until").text };
}

export function parseRelease(raw: unknown): Record<string, never> {
  return asEmptyObject(raw, "release");
}

export function parseList(raw: unknown): PluginListResult {
  const obj = asObject(raw, "list");
  if (!Array.isArray(obj.machines)) fail("list.machines", "expected an array.");
  const machines: PluginListedMachine[] = obj.machines.map((entry, index) => {
    const itemPath = `list.machines[${index}]`;
    const item = asObject(entry, itemPath);
    if (typeof item.ref !== "string" || !REF_PATTERN.test(item.ref)) {
      fail(`${itemPath}.ref`, "expected an ID matching [A-Za-z0-9._:-]{1,128}.");
    }
    if (typeof item.requestId !== "string" || !REQUEST_ID_PATTERN.test(item.requestId)) {
      fail(`${itemPath}.requestId`, "expected a valid requestId.");
    }
    const kind = asKind(item.kind, `${itemPath}.kind`);
    if (typeof item.size !== "string" || !SIZE_NAME.test(item.size)) {
      fail(`${itemPath}.size`, "expected a size name matching [a-z0-9][a-z0-9-]{0,31}.");
    }
    const until = asIsoTime(item.until, `${itemPath}.until`).text;
    if (typeof item.state !== "string" || !(PLUGIN_LIST_STATES as readonly string[]).includes(item.state)) {
      fail(`${itemPath}.state`, `expected one of ${PLUGIN_LIST_STATES.join(", ")}.`);
    }
    return {
      ref: item.ref,
      requestId: item.requestId,
      kind,
      size: item.size,
      until,
      state: item.state as PluginListState,
    };
  });
  return { machines };
}

export function parseDoctor(raw: unknown): PluginDoctorResult {
  const obj = asObject(raw, "doctor");
  if (!Array.isArray(obj.checks)) fail("doctor.checks", "expected an array.");
  const checks: PluginDoctorCheck[] = obj.checks.map((entry, index) => {
    const itemPath = `doctor.checks[${index}]`;
    const item = asObject(entry, itemPath);
    if (typeof item.id !== "string" || !CHECK_ID_PATTERN.test(item.id)) {
      fail(`${itemPath}.id`, "expected a check ID matching [a-z0-9][a-z0-9-]{0,63}.");
    }
    const name = asPlainText(item.name, `${itemPath}.name`, MAX_CHECK_NAME_LENGTH, false);
    if (typeof item.status !== "string" || !(PLUGIN_DOCTOR_STATUSES as readonly string[]).includes(item.status)) {
      fail(`${itemPath}.status`, `expected one of ${PLUGIN_DOCTOR_STATUSES.join(", ")}.`);
    }
    const detail = asPlainText(item.detail, `${itemPath}.detail`, MAX_DETAIL_LENGTH, true);
    return { id: item.id, name, status: item.status as PluginDoctorStatus, detail };
  });
  return { checks };
}
