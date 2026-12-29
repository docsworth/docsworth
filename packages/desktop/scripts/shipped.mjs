// The packages the CLI needs when it runs, from package-lock.json, and npm's list of parts (an SBOM) cut down to
// them. For the Mac app's bundle and for each release (scripts/sbom.mjs).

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

/**
 * npm's CycloneDX SBOM of all this repository's packages, cut down to the CLI's, each once. npm can't be asked for that:
 * `--omit dev` also leaves out what the CLI needs if anything here uses it for development as well (debug, ms, yaml
 * and entities), and npm 10 lists a package once for each copy installed.
 */
export function shippedSbom(sbom, lock) {
  const { dependencies, optionalDependencies, peerDependencies } = lock.packages[""];
  const own = { ...dependencies, ...optionalDependencies, ...peerDependencies };
  const needed = new Set(shipped(lock).map((at) => `${at.split("node_modules/").at(-1)}@${lock.packages[at].version}`));
  // Without what npm says of how and where this repository has each: a copy may be here for development alone.
  const here = ["cdx:npm:package:development", "cdx:npm:package:path"];
  const part = (c) => ({ ...c, scope: "required", properties: (c.properties ?? []).filter((p) => !here.includes(p.name)) });
  const parts = new Map(sbom.components.filter((c) => needed.has(c["bom-ref"])).map((c) => [c["bom-ref"], part(c)]));
  const missing = [...needed].filter((p) => !parts.has(p));
  if (missing.length) throw new Error(`npm's list of parts has no ${missing.join(", ")}, which the CLI needs`);

  // What each needs, of those: a package's copies together, and the CLI without what it's only developed with.
  const root = sbom.metadata.component["bom-ref"];
  const edges = new Map();
  for (const { ref, dependsOn } of sbom.dependencies) {
    if (ref !== root && !needed.has(ref)) continue;
    const on = dependsOn.filter((r) => needed.has(r) && (ref !== root || r.slice(0, r.lastIndexOf("@")) in own));
    edges.set(ref, new Set([...(edges.get(ref) ?? []), ...on]));
  }
  return {
    ...sbom,
    // npm names it after the folder it was asked in.
    metadata: { ...sbom.metadata, component: { ...sbom.metadata.component, name: lock.name } },
    components: [...parts.values()],
    dependencies: [...edges].map(([ref, on]) => ({ ref, dependsOn: [...on] })),
  };
}

/** Where Node finds `name` from the package at `at`: beside it, or up the tree. */
function resolved(lock, at, name) {
  for (let from = at; ; from = from.slice(0, Math.max(0, from.lastIndexOf("/node_modules/")))) {
    const place = `${from ? `${from}/` : ""}node_modules/${name}`;
    if (lock.packages[place]) return place;
    if (!from) return null;
  }
}
