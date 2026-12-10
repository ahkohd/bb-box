import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Asker } from "../core/box-stats.ts";

export const ASKER_WAIT_MS = 2_000;

type AskerSdk = Pick<BbPluginApi["sdk"]["threads"], "get" | "defaultExecutionOptions">;

function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function askerOf(sdk: { readonly threads: AskerSdk }, threadId: string, waitMs = ASKER_WAIT_MS): Promise<Asker | null> {
  const asked = Promise.all([sdk.threads.get({ threadId }).catch(() => null), sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null)]);
  const answer = await within(asked, waitMs);
  if (!answer) return null;
  const [thread, options] = answer;
  return { provider: thread?.providerId ?? null, model: options?.model ?? null };
}
