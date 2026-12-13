import type { SnapshotLedger, SnapshotOperation, SnapshotRecord, StoredPicture } from "./snapshot.ts";

export type PriceNow = (saved: SnapshotRecord) => SnapshotRecord;

export function ledgerAtPriceNow(saved: SnapshotLedger, priceNow: PriceNow): SnapshotLedger {
  const shown = (record: SnapshotRecord | null) => record && priceNow(record);
  return {
    get problem() {
      return saved.problem;
    },
    record: (id: string) => shown(saved.record(id)),
    records: (filter?: { readonly box?: string; readonly backend?: string }) => saved.records(filter).map(priceNow),
    updateRecord: (id: string, change: Partial<SnapshotRecord>) => shown(saved.updateRecord(id, change)),
    insertRecord: (record: SnapshotRecord) => saved.insertRecord(record),
    removeRecord: (id: string) => saved.removeRecord(id),
    operation: (id: string) => saved.operation(id),
    operations: (filter: Parameters<SnapshotLedger["operations"]>[0]) => saved.operations(filter),
    byRequest: (request: string) => saved.byRequest(request),
    operationWithTask: (task: string) => saved.operationWithTask(task),
    unsettled: () => saved.unsettled(),
    pins: () => saved.pins(),
    reservedBytes: (storage: string) => saved.reservedBytes(storage),
    changedSince: (snapshot: string, at: number) => saved.changedSince(snapshot, at),
    transaction<T>(work: () => T): T {
      return saved.transaction(work);
    },
    insertOperation: (operation: SnapshotOperation) => saved.insertOperation(operation),
    updateOperation: (id: string, change: Partial<SnapshotOperation>) => saved.updateOperation(id, change),
    prune: (now: number) => saved.prune(now),
    putPicture: (picture: StoredPicture) => saved.putPicture(picture),
    picture: (snapshot: string) => saved.picture(snapshot),
  };
}
