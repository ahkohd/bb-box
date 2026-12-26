import type { BoxRecord } from "./boxes.ts";
import type { DoctorCheck } from "../backends/types.ts";
import { PRODUCT } from "../brand.ts";

export type JoinProblem = "dns-timeout" | "dns" | "refused" | "unroutable" | "timeout" | "reset" | "slow" | "server";

export interface JoinTries {
  readonly failed: number;
  readonly next: number | null;
  readonly words: string;
  readonly problem: JoinProblem | null;
  readonly setup: boolean;
  readonly machine: string | null;
  readonly since?: number;
}

export type BackendVerdict = "others joined" | "none can reach" | "unknown";

export const JOIN_TRIES = 5;
export const JOIN_WAITS_MS: readonly number[] = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
export const JOIN_EVERY_MS = 30 * 60_000;
export const JOIN_GIVE_UP_MS = 24 * 60 * 60_000;

interface ProblemShape {
  readonly problem: JoinProblem;
  readonly matches: RegExp;
  readonly words: string;
}

const PROBLEMS: readonly ProblemShape[] = [
  { problem: "dns-timeout", matches: /Resolving timed out|EAI_AGAIN|Temporary failure in name resolution/i, words: "This box could not look up BB's address in time" },
  { problem: "dns", matches: /curl: \(6\)|Could not resolve host|ENOTFOUND|Name or service not known/i, words: "This box's DNS lookup found no address for BB" },
  { problem: "refused", matches: /Connection refused|ECONNREFUSED/i, words: "This box found BB's address, but nothing there accepted the connection: it was refused" },
  { problem: "unroutable", matches: /No route to host|Network is unreachable|EHOSTUNREACH|ENETUNREACH|Couldn't connect to server/i, words: "This box has no network route to BB's address" },
  { problem: "reset", matches: /Connection reset|ECONNRESET|Empty reply from server|Recv failure|curl: \((52|56)\)/i, words: "The connection from this box to BB was cut off before BB answered" },
  { problem: "timeout", matches: /curl: \(28\)|Connection timed out|Timeout was reached|Operation timed out|ETIMEDOUT|curl: \(7\)/i, words: "This box could not reach BB's address in time: the connection timed out" },
  { problem: "slow", matches: /BB did not finish adding the box as a machine within/i, words: "" },
];

const PROBLEM_LINE = /curl: \(\d+\)[^\n]*/;
const MOST_DETAIL_CHARACTERS = 200;

export interface FoundProblem {
  readonly problem: JoinProblem;
  readonly sentence: string;
}

function detailOf(text: string, matches: RegExp): string {
  const curl = text.match(PROBLEM_LINE)?.[0];
  if (curl) return curl.trim().replace(/\.$/, "");
  const line = text.split("\n").find((each) => matches.test(each)) ?? text;
  return line.trim().replace(/\.$/, "").slice(0, MOST_DETAIL_CHARACTERS);
}

const SERVER_REQUEST_PREFIX = `${PRODUCT}'s own request to BB's server failed`;
const LEGACY_FETCH_FAILED = /^Enrolling [^\n]+ failed: fetch failed\.?$/;
const MAX_CAUSE_DEPTH = 8;

export class StatusRequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusRequestTimeoutError";
  }
}
const SERVER_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
]);

interface ErrorNode {
  readonly error: unknown;
  readonly name: string;
  readonly message: string;
  readonly code: string | null;
  readonly errors: readonly ErrorNode[][];
}

function errorChain(error: unknown, seen = new Set<unknown>(), depth = 0): ErrorNode[] {
  const nodes: ErrorNode[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && depth + nodes.length < MAX_CAUSE_DEPTH && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object") {
      const record = current as {
        readonly name?: unknown;
        readonly message?: unknown;
        readonly code?: unknown;
        readonly cause?: unknown;
        readonly errors?: unknown;
      };
      const name = typeof record.name === "string" ? record.name : "";
      const message = typeof record.message === "string" ? record.message : String(current);
      const code = typeof record.code === "string" && record.code.length > 0 ? record.code : null;
      const errors = Array.isArray(record.errors)
        ? record.errors
            .slice(0, MAX_CAUSE_DEPTH)
            .map((inner) => errorChain(inner, seen, depth + nodes.length + 1))
            .filter((chain) => chain.length > 0)
        : [];
      nodes.push({ error: current, name, message, code, errors });
      current = record.cause;
    } else {
      nodes.push({ error: current, name: "", message: String(current), code: null, errors: [] });
      break;
    }
  }
  return nodes;
}

function flattenErrorNodes(chain: readonly ErrorNode[]): ErrorNode[] {
  const all: ErrorNode[] = [];
  for (const node of chain) {
    all.push(node);
    for (const inner of node.errors) all.push(...flattenErrorNodes(inner));
  }
  return all;
}

function formatErrorNode(node: ErrorNode): string {
  const message = node.message.replace(/[\r\n]+/g, " ").trim().replace(/\.$/, "");
  const base = node.code && message ? `${node.code}: ${message}` : node.code || message || node.name || "unknown error";
  if (!node.errors.length) return base;
  return `${base} [${node.errors.map(formatErrorChain).join("; ")}]`;
}

function formatErrorChain(chain: readonly ErrorNode[]): string {
  return chain.map(formatErrorNode).join(" -> ");
}

export function errorCauseChain(error: unknown): string {
  const nodes = errorChain(error);
  if (!nodes.length) return String(error);
  return formatErrorChain(nodes);
}

function isFetchFailedNode(node: ErrorNode): boolean {
  return (node.error instanceof TypeError || node.name === "TypeError") && /^fetch failed\b/i.test(node.message);
}

function isServerTimeoutNode(node: ErrorNode): boolean {
  return node.name === "BbRequestTimeoutError" || node.name === "StatusRequestTimeoutError";
}

function isServerNetworkCodeNode(node: ErrorNode): boolean {
  return node.code !== null && SERVER_NETWORK_CODES.has(node.code);
}

function nodeHasServerNetworkCode(node: ErrorNode): boolean {
  return isServerNetworkCodeNode(node) || node.errors.some((inner) => flattenErrorNodes(inner).some(isServerNetworkCodeNode));
}

function nodeHasServerTimeout(node: ErrorNode): boolean {
  return isServerTimeoutNode(node) || node.errors.some((inner) => flattenErrorNodes(inner).some(isServerTimeoutNode));
}

function isHttpResponseError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { readonly name?: unknown; readonly status?: unknown };
  return record.name === "BbHttpError" || typeof record.status === "number";
}

export function serverRequestCause(error: unknown): string | null {
  if (isHttpResponseError(error)) return null;
  const nodes = errorChain(error);
  const all = flattenErrorNodes(nodes);
  if (all.some((node) => isHttpResponseError(node.error))) return null;
  if (!all.some((node) => isFetchFailedNode(node) || isServerNetworkCodeNode(node) || isServerTimeoutNode(node))) return null;
  const coded = [...nodes].reverse().find(nodeHasServerNetworkCode);
  if (coded) return formatErrorNode(coded);
  const timedOut = [...nodes].reverse().find(nodeHasServerTimeout);
  if (timedOut) return formatErrorNode(timedOut);
  const deepest = nodes.at(-1);
  return deepest ? formatErrorNode(deepest) : "fetch failed";
}

export function serverRequestSentence(error: unknown): string | null {
  const cause = serverRequestCause(error);
  if (cause === null) return null;
  return `${SERVER_REQUEST_PREFIX} (${cause.slice(0, MOST_DETAIL_CHARACTERS)}).`;
}

function extractServerSentence(text: string): string | null {
  const marker = `${SERVER_REQUEST_PREFIX} (`;
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const open = start + SERVER_REQUEST_PREFIX.length + 1;
  const lineEnd = text.indexOf("\n", open);
  const limit = lineEnd >= 0 ? lineEnd : text.length;
  let depth = 0;
  let close = -1;
  for (let i = open; i < limit; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) {
    const sentenceEnd = text.indexOf(").", open);
    if (sentenceEnd >= 0 && sentenceEnd < limit) close = sentenceEnd;
    else if (limit > open + 1 && text[limit - 1] === ")") close = limit - 1;
    else if (limit > open + 2 && text[limit - 2] === ")" && text[limit - 1] === ".") close = limit - 2;
  }
  if (close <= open + 1) return null;
  const detail = text.slice(open + 1, close);
  return `${SERVER_REQUEST_PREFIX} (${detail}).`;
}

export function joinProblem(text: string): FoundProblem | null {
  const server = extractServerSentence(text);
  if (server) return { problem: "server", sentence: server };
  const trimmed = text.trim();
  if (LEGACY_FETCH_FAILED.test(trimmed)) return { problem: "server", sentence: `${SERVER_REQUEST_PREFIX} (fetch failed).` };
  const shape = PROBLEMS.find((each) => each.matches.test(text));
  if (!shape) return null;
  if (!shape.words) return { problem: shape.problem, sentence: sentence(detailOf(text, shape.matches)) };
  const plain = `${shape.words} (`;
  const plainEnd = text.startsWith(plain) ? text.indexOf(").", plain.length) : -1;
  if (plainEnd >= 0) return { problem: shape.problem, sentence: text.slice(0, plainEnd + 2) };
  return { problem: shape.problem, sentence: `${shape.words} (${detailOf(text, shape.matches)}).` };
}

export function plainJoinFailure(text: string): string {
  return joinProblem(text)?.sentence ?? text;
}

export function reachesBb(problem: JoinProblem): boolean {
  return problem !== "slow" && problem !== "server";
}

function clearlySetup(problem: JoinProblem): boolean {
  return problem === "refused" || problem === "unroutable";
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function firstTry(box: BoxRecord): boolean {
  return box.enrol.state === "enrolling" && !box.joinTries;
}

function cannotReach(box: BoxRecord): boolean {
  return !!box.joinTries?.problem && reachesBb(box.joinTries.problem) && (box.enrol.state === "failed" || box.enrol.state === "enrolling");
}

function failedWithoutServerProblem(box: BoxRecord): boolean {
  return box.enrol.state === "failed" && !box.joinTries && joinProblem(box.enrol.error ?? "")?.problem !== "server";
}

export function backendVerdict(box: BoxRecord, all: readonly BoxRecord[]): BackendVerdict {
  const peers = all.filter((other) => other.id !== box.id && other.backend === box.backend && other.state === "ready" && other.role !== "machine");
  if (peers.some((peer) => peer.enrol.state === "enrolled")) return "others joined";
  if (peers.some(firstTry)) return "unknown";
  return peers.every((peer) => cannotReach(peer) || peer.enrol.state === "off" || failedWithoutServerProblem(peer)) ? "none can reach" : "unknown";
}

export interface NextTry {
  readonly gaveUp: boolean;
  readonly next: number | null;
  readonly setup: boolean;
}

export function nextTry(input: { readonly failed: number; readonly problem: JoinProblem; readonly verdict: BackendVerdict; readonly now: number; readonly since: number; readonly waits?: readonly number[] }): NextTry {
  const everyBox = reachesBb(input.problem) && input.verdict === "none can reach";
  const gaveUp = input.failed >= JOIN_TRIES || (everyBox && clearlySetup(input.problem));
  const waits = input.waits ?? JOIN_WAITS_MS;
  const wait = gaveUp ? (waits.at(-1) ?? JOIN_EVERY_MS) : (waits[input.failed - 1] ?? waits.at(-1) ?? JOIN_EVERY_MS);
  const next = input.now + wait;
  return { gaveUp, next: gaveUp && next - input.since > JOIN_GIVE_UP_MS ? null : next, setup: gaveUp && everyBox };
}

function tries(count: number): string {
  return count === 1 ? "1 try" : `${count} tries`;
}

export function gaveUpWords(input: { readonly sentence: string; readonly failed: number; readonly verdict: BackendVerdict; readonly backendLabel: string; readonly setup: boolean; readonly stopped: boolean; readonly problem?: JoinProblem | null }): string {
  const problem = input.problem ?? joinProblem(input.sentence)?.problem ?? null;
  const after = `It failed ${tries(input.failed)}.`;
  const blame =
    problem === "server"
      ? ""
      : input.setup
        ? `No box on ${input.backendLabel} can reach BB, so BB's address is likely one its boxes cannot reach: turn the tailnet on in BB Box's settings, or give BB a URL its boxes can reach (docs/guide/tailnet.md).`
        : input.verdict === "others joined"
          ? `Other boxes on ${input.backendLabel} joined BB, so BB's setup is fine: the fault is in this box's network.`
          : "";
  const next = input.stopped
    ? `${PRODUCT} gave up after ${JOIN_GIVE_UP_MS / 3_600_000} hours of tries; Join BB again starts a new round.`
    : `${PRODUCT} tries again every ${JOIN_EVERY_MS / 60_000} minutes for up to ${JOIN_GIVE_UP_MS / 3_600_000} hours; Join BB again tries at once.`;
  return [input.sentence, after, blame, next].filter(Boolean).join(" ");
}

export function failedBeforeTries(box: BoxRecord): boolean {
  return box.state === "ready" && box.role !== "machine" && box.capabilities.enrol && box.enrol.state === "failed" && !box.joinTries && joinProblem(box.enrol.error ?? "") !== null;
}

export function waitingToJoin(box: BoxRecord): boolean {
  return !!box.joinTries && box.joinTries.next !== null && ((box.enrol.state === "enrolling" && !box.enrol.hostId) || box.enrol.state === "failed");
}

export function dueToJoin(box: BoxRecord, now: number): boolean {
  return box.state === "ready" && waitingToJoin(box) && box.joinTries!.next! <= now;
}

export function tryWords(failed: number): string {
  return failed < JOIN_TRIES ? `try ${failed + 1} of ${JOIN_TRIES}` : `try ${failed + 1}`;
}

export function waitWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.round(seconds / 60);
  return seconds < 60 ? `${seconds} s` : minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

function utcMinute(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace("T", " ");
}

export function silentSinceWords(since: number): string {
  return `${PRODUCT} has had no answer from BB since ${utcMinute(since)} UTC and asks on`;
}

export function joiningWords(tries: Pick<JoinTries, "failed" | "next" | "words">, now: number): string {
  const step =
    tries.next === null
      ? `joining BB, ${tryWords(tries.failed)}`
      : tries.next <= now
        ? `joining BB: ${tryWords(tries.failed)} starts now`
        : `joining BB: ${tryWords(tries.failed)} starts in ${waitWords(tries.next - now)}`;
  return tries.failed > 0 && tries.words ? `${step}. Try ${tries.failed} failed: ${tries.words.replace(/\.$/, "")}` : step;
}

export function joinChecks(boxes: readonly BoxRecord[], now: number): DoctorCheck[] {
  return boxes.flatMap((box): DoctorCheck[] => {
    if (box.state !== "ready") return [];
    const name = `${box.name} joining BB`;
    if (box.enrol.state === "enrolling" && box.enrol.bbSilentSince) {
      return [
        {
          id: `join.${box.name}`,
          name,
          status: "warn",
          detail: `Box ${box.name} on ${box.backendLabel}: ${silentSinceWords(box.enrol.bbSilentSince)}.`,
          fix: "Check BB's server and its logs. BB Box keeps the machine and asks on.",
        },
      ];
    }
    const tries = box.joinTries;
    if (!tries || (box.enrol.state !== "enrolling" && box.enrol.state !== "failed")) return [];
    if (box.enrol.state === "enrolling") {
      return [{ id: `join.${box.name}`, name, status: "warn", detail: `Box ${box.name} on ${box.backendLabel} is ${joiningWords(tries, now)}.`, fix: `${PRODUCT} tries again by itself. Join BB again on the box's page, or bb box enrol, tries at once.` }];
    }
    return [
      tries.setup
        ? { id: `join.${box.name}`, name, status: "fail", detail: box.enrol.error ?? tries.words, fix: "Turn the tailnet on in BB Box's settings, or give BB a URL its boxes can reach. Then Join BB again on the box's page tries at once." }
        : tries.problem === "server"
          ? { id: `join.${box.name}`, name, status: "warn", detail: box.enrol.error ?? tries.words, fix: "Check BB's server and its logs. Join BB again on the box's page, or bb box enrol, tries at once." }
          : { id: `join.${box.name}`, name, status: "warn", detail: box.enrol.error ?? tries.words, fix: "Look at the box's network and DNS, or release it and make another." },
    ];
  });
}
