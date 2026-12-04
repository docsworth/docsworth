// Where the extension keeps serve's token: in its own IndexedDB. That survives a Chrome
// restart, and content scripts can't read it: a content script's IndexedDB is the page's,
// not the extension's. It is never in Chrome's local storage area, which content scripts can
// read, and never in a message.

export interface TokenStore {
  get(): Promise<string | null>;
  set(token: string): Promise<void>;
  clear(): Promise<void>;
}

const DB = "docsworth";
const STORE = "secrets";
const KEY = "token";

/** The extension's IndexedDB. */
export function indexedDbTokenStore(idb: IDBFactory = indexedDB): TokenStore {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const run = async <T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = op(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    async get() {
      const v = await run("readonly", (s) => s.get(KEY));
      return typeof v === "string" ? v : null;
    },
    async set(token) {
      await run("readwrite", (s) => s.put(token, KEY));
    },
    async clear() {
      await run("readwrite", (s) => s.delete(KEY));
    },
  };
}

/** For tests: happy-dom has no IndexedDB. The real store is exercised in a real Chrome. */
export function memoryTokenStore(initial: string | null = null): TokenStore & { value: string | null } {
  const store = {
    value: initial,
    async get() {
      return store.value;
    },
    async set(token: string) {
      store.value = token;
    },
    async clear() {
      store.value = null;
    },
  };
  return store;
}
