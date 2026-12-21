// Wave 0 item 0.6 — the `@/lib/server/photoStorage` mock for the photo tests.
//
// Deliberately imports NOTHING from the app: a `vi.mock` factory for
// photoStorage that pulled in a module which itself imports photoStorage would
// wait on its own result forever.

export interface StorageState {
  bucket: Map<string, Uint8Array>;
  failDeletes: Set<string>;
  deletes: string[];
  signed: string[];
  storageInLock: number;
  inLock: boolean;
  /** Every provider DELETE fails while true. */
  failAll?: boolean;
  /** Runs inside a provider DELETE: what another request does meanwhile. */
  during?: (key: string) => void;
}

export function storageMock(get: () => StorageState) {
  return {
    UPLOAD_URL_TTL_SECONDS: 900,
    DOWNLOAD_URL_TTL_SECONDS: 600,
    isPhotoStorageConfigured: () => true,
    uploadUrl: (_userId: string, key: string) => {
      get().signed.push(key);
      return `https://bucket.test/${key}`;
    },
    downloadUrl: (_userId: string, key: string) => `https://bucket.test/${key}`,
    deleteObject: async (_userId: string, key: string) => {
      const state = get();
      if (state.inLock) state.storageInLock += 1;
      state.deletes.push(key);
      state.during?.(key);
      if (state.failAll || state.failDeletes.has(key)) return false;
      state.bucket.delete(key);
      return true;
    },
  };
}
