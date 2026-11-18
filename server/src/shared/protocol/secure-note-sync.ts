import type { Hex } from "@pnlx/protocol-types";

export interface SecureNoteSnapshot {
  commitments: Hex[];
  root: Hex;
}

export interface SecureNoteReader {
  secureNoteSnapshot?(cached?: Hex[]): SecureNoteSnapshot;
  secureNoteSnapshotAsync?(cached?: Hex[]): Promise<SecureNoteSnapshot>;
}

export interface SecureNoteStore {
  marginCommitments: Set<Hex>;
  marginMembershipRoot(): Hex;
  replaceMarginCommitments(commitments: Hex[]): void;
}

interface SyncState {
  current?: Promise<void>;
  next?: Promise<void>;
}

const SYNCS = new WeakMap<object, SyncState>();

export function syncSecureNotesAsync(reader: SecureNoteReader, store: SecureNoteStore): Promise<void> {
  if (!reader.secureNoteSnapshotAsync) {
    if (!reader.secureNoteSnapshot) return Promise.reject(new Error("secure note reader unavailable"));
    try {
      apply(store, store.marginMembershipRoot(), reader.secureNoteSnapshot([...store.marginCommitments]));
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const state = SYNCS.get(store) ?? {};
  SYNCS.set(store, state);
  const run = () => {
    const before = store.marginMembershipRoot();
    const work = reader.secureNoteSnapshotAsync!([...store.marginCommitments])
      .then((snapshot) => apply(store, before, snapshot))
      .finally(() => { if (state.current === work) state.current = undefined; });
    state.current = work;
    return work;
  };
  if (!state.current) return run();
  state.next ??= state.current.catch(() => undefined).then(() => {
    state.next = undefined;
    return run();
  });
  return state.next;
}

function apply(store: SecureNoteStore, rootAtStart: Hex, snapshot: SecureNoteSnapshot): void {
  const current = store.marginMembershipRoot();
  if (snapshot.root === current || current !== rootAtStart) return;
  store.replaceMarginCommitments(snapshot.commitments);
}
