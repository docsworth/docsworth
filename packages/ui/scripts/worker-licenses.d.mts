/** See ./worker-licenses.mjs: `worker` goes in Vite's `worker.plugins`, `page` in its `plugins`. */
export function workerLicenses(fileName: string): {
  worker: { name: string; generateBundle(this: { error(message: string): never }, options: unknown, bundle: Record<string, { moduleIds?: string[] }>): void };
  page: { name: string; generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: string }): unknown }): void };
};
