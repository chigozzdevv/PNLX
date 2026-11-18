import { describe, expect, test } from "bun:test";
import { digestToFieldHex, secureMarginRoot } from "@pnlx/crypto";
import type { Hex } from "@pnlx/protocol-types";
import { syncSecureNotesAsync } from "@/shared/protocol/secure-note-sync";
import { ProtocolStore } from "@/shared/state/store";
import { OnchainRelayService } from "@/workers/onchain/onchain.service";

const leaf = (index: number) => digestToFieldHex(`secure-note-sync:${index}`);
const leaves = (count: number) => Array.from({ length: count }, (_, index) => leaf(index));

function chainOf(commitments: Hex[]) {
  let inFlight = 0;
  let peak = 0;
  const calls: string[] = [];
  const answer = (payload: { functionName: string; args?: string[] }) => {
    calls.push(payload.functionName);
    if (payload.functionName === "secure_note_root") return secureMarginRoot(commitments);
    if (payload.functionName === "secure_note_count") return String(commitments.length);
    return commitments[Number(payload.args![1])]!;
  };
  const relayer = {
    read: ({ payload }: { payload: { functionName: string; args?: string[] } }) => ({ output: `"${answer(payload)}"` }),
    async readAsync({ payload }: { payload: { functionName: string; args?: string[] } }) {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(1);
      inFlight--;
      return { output: `"${answer(payload)}"` };
    },
  };
  const service = new OnchainRelayService(relayer as never,
    { enabled: true, deployment: { contracts: { "shielded-pool": "CPOOL" } } } as never);
  return { service, calls, peak: () => peak };
}

describe("asynchronous secure note snapshot", () => {
  test("matches the blocking reader while reading new leaves in parallel", async () => {
    const chain = chainOf(leaves(20));
    const cached = leaves(3);
    const asyncSnapshot = await chain.service.secureNoteSnapshotAsync(cached);
    expect(asyncSnapshot).toEqual(chain.service.secureNoteSnapshot(cached));
    expect(asyncSnapshot.commitments).toEqual(leaves(20));
    expect(chain.peak()).toBe(8);
  });

  test("returns the cache after one root read when nothing changed", async () => {
    const chain = chainOf(leaves(5));
    expect(await chain.service.secureNoteSnapshotAsync(leaves(5))).toEqual({ commitments: leaves(5), root: secureMarginRoot(leaves(5)) });
    expect(chain.calls).toEqual(["secure_note_root"]);
  });

  test("rebuilds from scratch when the cached prefix diverges from the chain", async () => {
    const chain = chainOf(leaves(4));
    const snapshot = await chain.service.secureNoteSnapshotAsync([leaf(0), digestToFieldHex("foreign")]);
    expect(snapshot.commitments).toEqual(leaves(4));
  });
});

describe("secure note sync", () => {
  test("concurrent callers share one follow-up read instead of queueing one each", async () => {
    const store = new ProtocolStore();
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reader = { async secureNoteSnapshotAsync() {
      reads++;
      if (reads === 1) await gate;
      return { commitments: leaves(reads), root: secureMarginRoot(leaves(reads)) };
    } };
    const first = syncSecureNotesAsync(reader, store);
    const waiting = [syncSecureNotesAsync(reader, store), syncSecureNotesAsync(reader, store), syncSecureNotesAsync(reader, store)];
    release();
    await Promise.all([first, ...waiting]);
    expect(reads).toBe(2);
    expect([...store.marginCommitments]).toEqual(leaves(2));
  });

  test("keeps a tree another writer applied while the read was in flight", async () => {
    const store = new ProtocolStore();
    const reader = { async secureNoteSnapshotAsync() {
      store.replaceMarginCommitments(leaves(3));
      return { commitments: leaves(1), root: secureMarginRoot(leaves(1)) };
    } };
    await syncSecureNotesAsync(reader, store);
    expect([...store.marginCommitments]).toEqual(leaves(3));
  });

  test("falls back to the blocking reader and reports a missing reader", async () => {
    const store = new ProtocolStore();
    await syncSecureNotesAsync({ secureNoteSnapshot: () => ({ commitments: leaves(2), root: secureMarginRoot(leaves(2)) }) }, store);
    expect([...store.marginCommitments]).toEqual(leaves(2));
    await expect(syncSecureNotesAsync({}, store)).rejects.toThrow("secure note reader unavailable");
  });
});
