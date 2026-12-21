// Where the extension keeps serve's token: in its own IndexedDB. That survives a Chrome
// restart, and content scripts can't read it: a content script's IndexedDB is the page's,
// not the extension's. It is never in Chrome's local storage area, which content scripts can
// read. It reaches the extension in a message only from the web app's tab its Connect opened
// (from-browser.ts), and is never sent in one.
//
// Beside the token, a generation: every save and every clear moves it on, in the same
// transaction. A hand-off from the browser keeps its token only through setIf, which saves it
// only if the generation is still the one read when Connect was clicked; so do pairing's
// approval and the options page's own saves (Advanced's paste, and Disconnect through clearIf),
// on the generation their page read when it acted, so another page's team join between is never
// written over. IndexedDB runs read-write transactions on one store one at a time, so a
// Disconnect in another page (a clear) and a setIf never interleave: whichever commits second
// sees the first.

export interface TokenStore {
  get(): Promise<string | null>;
  /** The token and the generation, read together. */
  snapshot(): Promise<{ token: string | null; generation: number }>;
  set(token: string): Promise<void>;
  /** Saves `token` only if the generation is still `generation`; says whether it did. A save moves it to `generation + 1`. */
  setIf(generation: number, token: string): Promise<boolean>;
  clear(): Promise<void>;
  /** Clears the token only if the generation is still `generation`: undoes a save nothing came after. */
  clearIf(generation: number): Promise<boolean>;
}

const DB = "docsworth";
const STORE = "secrets";
const KEY = "token";
const GENERATION = "generation";

const asToken = (v: unknown) => (typeof v === "string" ? v : null);
const asGeneration = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : 0);

type Run = <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, give: (v: T) => void) => void) => Promise<T>;

/**
 * Transactions on the store, in `idb`. One call is one transaction: `body` issues its requests on
 * the store and says what the transaction gives through `give`. Resolves once it has committed,
 * with what `body` gave.
 */
function transactions(idb: IDBFactory): Run {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return async <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, give: (v: T) => void) => void): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        let result!: T;
        body(tx.objectStore(STORE), (v) => (result = v));
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
}

/**
 * Whether a token is kept, for the worker's toolbar icon: a count of the token's key, so its
 * value is never read into the worker, which never sees the token.
 */
export function tokenKept(idb: IDBFactory = indexedDB): Promise<boolean> {
  return transactions(idb)<boolean>("readonly", (s, give) => {
    const req = s.count(KEY);
    req.onsuccess = () => give(req.result > 0);
  });
}

/** The extension's IndexedDB. */
export function indexedDbTokenStore(idb: IDBFactory = indexedDB): TokenStore {
  const run = transactions(idb);
  /** Reads the generation, then calls `then` with it, in the same transaction. */
  const withGeneration = (store: IDBObjectStore, then: (generation: number) => void) => {
    const req = store.get(GENERATION);
    req.onsuccess = () => then(asGeneration(req.result));
  };
  return {
    get: () =>
      run<string | null>("readonly", (s, give) => {
        const req = s.get(KEY);
        req.onsuccess = () => give(asToken(req.result));
      }),
    snapshot: () =>
      run<{ token: string | null; generation: number }>("readonly", (s, give) => {
        const req = s.get(KEY);
        req.onsuccess = () => withGeneration(s, (generation) => give({ token: asToken(req.result), generation }));
      }),
    set: (token) =>
      run<void>("readwrite", (s) =>
        withGeneration(s, (g) => {
          s.put(token, KEY);
          s.put(g + 1, GENERATION);
        }),
      ),
    setIf: (generation, token) =>
      run<boolean>("readwrite", (s, give) =>
        withGeneration(s, (g) => {
          if (g !== generation) return give(false);
          s.put(token, KEY);
          s.put(g + 1, GENERATION);
          give(true);
        }),
      ),
    clear: () =>
      run<void>("readwrite", (s) =>
        withGeneration(s, (g) => {
          s.delete(KEY);
          s.put(g + 1, GENERATION);
        }),
      ),
    clearIf: (generation) =>
      run<boolean>("readwrite", (s, give) =>
        withGeneration(s, (g) => {
          if (g !== generation) return give(false);
          s.delete(KEY);
          s.put(g + 1, GENERATION);
          give(true);
        }),
      ),
  };
}

/** For tests: happy-dom has no IndexedDB. The real store is exercised in a real Chrome. */
export function memoryTokenStore(initial: string | null = null): TokenStore & { value: string | null; generation: number } {
  const store = {
    value: initial,
    generation: 0,
    async get() {
      return store.value;
    },
    async snapshot() {
      return { token: store.value, generation: store.generation };
    },
    async set(token: string) {
      store.value = token;
      store.generation++;
    },
    async setIf(generation: number, token: string) {
      if (store.generation !== generation) return false;
      store.value = token;
      store.generation++;
      return true;
    },
    async clear() {
      store.value = null;
      store.generation++;
    },
    async clearIf(generation: number) {
      if (store.generation !== generation) return false;
      store.value = null;
      store.generation++;
      return true;
    },
  };
  return store;
}
