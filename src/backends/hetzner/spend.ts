import type { EurosBeforeVat } from "./api.ts";
import { PRODUCT } from "../../brand.ts";

export interface BilledServer {
  readonly hostId: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

const HOUR_MS = 3_600_000;

export function startOfMonthUtc(atMs: number): number {
  const at = new Date(atMs);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1);
}

export function startOfNextMonthUtc(atMs: number): number {
  const at = new Date(atMs);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

export function billedThisMonth(server: BilledServer, price: EurosBeforeVat, nowMs: number): number {
  const from = Math.max(server.startedAtMs, startOfMonthUtc(nowMs));
  const to = Math.min(server.endedAtMs ?? nowMs, nowMs);
  if (to < from || (server.endedAtMs !== null && server.endedAtMs <= startOfMonthUtc(nowMs))) return 0;
  return Math.min(price.monthly, Math.max(1, Math.ceil((to - from) / HOUR_MS)) * price.hourly);
}

export function spentThisMonth(servers: readonly BilledServer[], price: EurosBeforeVat, nowMs: number): number {
  return servers.reduce((sum, server) => sum + billedThisMonth(server, price, nowMs), 0);
}

function billedInMonthUpTo(server: BilledServer, price: EurosBeforeVat, monthStartMs: number, atMs: number): number {
  const from = Math.max(server.startedAtMs, monthStartMs);
  const to = Math.min(server.endedAtMs ?? atMs, atMs);
  if (to <= from) return 0;
  return Math.min(price.monthly, Math.ceil((to - from) / HOUR_MS) * price.hourly);
}

export function billedBetween(server: BilledServer, price: EurosBeforeVat, fromMs: number, toMs: number): number {
  let sum = 0;
  for (let month = startOfMonthUtc(fromMs); month < toMs; month = startOfNextMonthUtc(month)) {
    const from = Math.max(fromMs, month);
    const to = Math.min(toMs, startOfNextMonthUtc(month));
    sum += billedInMonthUpTo(server, price, month, to) - billedInMonthUpTo(server, price, month, from);
  }
  return sum;
}

export function nextHourOf(servers: number, price: EurosBeforeVat): number {
  return servers * price.hourly;
}

export function serverAndIpv4(prices: { server: EurosBeforeVat; ipv4: EurosBeforeVat }): EurosBeforeVat {
  return { hourly: prices.server.hourly + prices.ipv4.hourly, monthly: prices.server.monthly + prices.ipv4.monthly };
}

export function euros(amount: number): string {
  return `EUR ${amount.toFixed(2)}`;
}

export const HOURS_AT_LIST_PRICE = "the hours of hosts and image builds so far this month at list price, with IPv4";
export const HOURS_LEAVE_OUT = `volumes, snapshot images, primary IPs on no server, traffic and servers ${PRODUCT} has no record of`;
