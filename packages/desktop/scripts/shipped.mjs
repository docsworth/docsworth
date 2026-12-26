// The packages the CLI needs when it runs, from package-lock.json.

/** Their places in the lockfile (`node_modules/x`, `node_modules/x/node_modules/y`), sorted. */
export function shipped(lock) {
  const found = new Set();
  const visit = (at) => {
    const entry = lock.packages[at];
    const optional = { ...entry.optionalDependencies };
    for (const [name, meta] of Object.entries(entry.peerDependenciesMeta ?? {})) if (meta.optional) optional[name] = "";
    for (const name of Object.keys({ ...entry.dependencies, ...entry.peerDependencies, ...optional })) {
      const place = resolved(lock, at, name);
      if (!place) {
        if (name in optional) continue;
        throw new Error(`package-lock.json has no ${name}, which ${at || "the CLI"} needs`);
      }
      // A peer it can do without is only there for something else in this repository.
      if (found.has(place) || (name in optional && !(name in (entry.optionalDependencies ?? {})))) continue;
      found.add(place);
      visit(place);
    }
  };
  visit("");
  return [...found].sort();
}

/** Where Node finds `name` from the package at `at`: beside it, or up the tree. */
function resolved(lock, at, name) {
  for (let from = at; ; from = from.slice(0, Math.max(0, from.lastIndexOf("/node_modules/")))) {
    const place = `${from ? `${from}/` : ""}node_modules/${name}`;
    if (lock.packages[place]) return place;
    if (!from) return null;
  }
}
