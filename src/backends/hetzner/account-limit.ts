import type { BackendStorage } from "../types.ts";

const ACCOUNT_LIMIT_KEY = "account-limit";
export const ACCOUNT_LIMIT_COOL_DOWNS_MS = [15, 30, 60, 120].map((minutes) => minutes * 60_000);
const REFUSALS_IN_A_ROW_FORGOTTEN_AFTER_MS = 24 * 3_600_000;

export interface AccountLimitRefusal {
  readonly atMs: number;
  readonly said: string;
  readonly inARow: number;
  readonly untilMs: number;
  readonly serverType?: string;
}

export interface AccountLimitOutcomes {
  refused(said: string, serverType: string): Promise<void>;
  made(serverType: string): Promise<void>;
}

export class AccountLimit implements AccountLimitOutcomes {
  readonly #storage: BackendStorage;
  readonly #now: () => number;

  constructor(storage: BackendStorage, now: () => number) {
    this.#storage = storage;
    this.#now = now;
  }

  async last(): Promise<AccountLimitRefusal | null> {
    return (await this.#storage.get<AccountLimitRefusal>(ACCOUNT_LIMIT_KEY)) ?? null;
  }

  async coolingDown(): Promise<AccountLimitRefusal | null> {
    const last = await this.last();
    return last && this.#now() < last.untilMs ? last : null;
  }

  async refused(said: string, serverType: string): Promise<void> {
    const now = this.#now();
    const last = await this.last();
    if (last && now < last.untilMs) {
      await this.#storage.set(ACCOUNT_LIMIT_KEY, { ...last, atMs: now, said, serverType } satisfies AccountLimitRefusal);
      return;
    }
    const stillInARow = last && now - last.atMs <= REFUSALS_IN_A_ROW_FORGOTTEN_AFTER_MS ? last.inARow : 0;
    const inARow = stillInARow + 1;
    const coolDownMs = ACCOUNT_LIMIT_COOL_DOWNS_MS[Math.min(inARow, ACCOUNT_LIMIT_COOL_DOWNS_MS.length) - 1]!;
    await this.#storage.set(ACCOUNT_LIMIT_KEY, { atMs: now, said, inARow, untilMs: now + coolDownMs, serverType } satisfies AccountLimitRefusal);
  }

  async made(serverType: string): Promise<void> {
    const last = await this.last();
    if (last && (last.serverType === undefined || last.serverType === serverType)) await this.#storage.delete(ACCOUNT_LIMIT_KEY);
  }
}

export function refusedWords(refusal: AccountLimitRefusal): string {
  return `Hetzner Cloud refused a new server for the account's limit at ${new Date(refusal.atMs).toISOString()}, saying "${refusal.said}"`;
}

export function askedAgainWords(refusal: AccountLimitRefusal): string {
  return `Hetzner Cloud is asked for a new server again after ${new Date(refusal.untilMs).toISOString()}`;
}
