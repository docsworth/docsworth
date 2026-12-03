/** Calls back when any key starting with `prefix` changes in storage.session; returns an unsubscribe. */
export function watchSession(prefix: string, cb: () => void): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "session" && Object.keys(changes).some((k) => k.startsWith(prefix))) cb();
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
