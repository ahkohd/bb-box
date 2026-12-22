import { generateKeyPair, type SshKeyType } from "../transports/ssh.ts";
import type { BackendStorage } from "./types.ts";

export interface StoredKeyPair {
  readonly privateKey: string;
  readonly publicKey: string;
}

let keysInTurn: Promise<unknown> = Promise.resolve();

export function storedKeyPair(storage: BackendStorage, key: string, keyType: SshKeyType = "ssh-ed25519"): Promise<StoredKeyPair> {
  const turn = keysInTurn.then(async () => {
    const stored = await storage.get<StoredKeyPair>(key);
    if (stored) return stored;
    const made = await generateKeyPair("ssh-keygen", keyType);
    await storage.set(key, made);
    return made;
  });
  keysInTurn = turn.catch(() => undefined);
  return turn;
}
