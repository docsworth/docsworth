// What the files a page names are called, as the terminal and the web app say how many of them changed since it was
// verified (since-verified.ts). It imports nothing: the web app shares it.

/** `n` of the `named` things a page names, of which `folders` are folders, told of whole: "the file it names", "2 of the 5 files and folders it names". */
export function ofNamed(n: number, { named, folders = 0 }: { named: number; folders?: number }): string {
  if (named === 1) return folders ? "the folder it names" : "the file it names";
  const what = folders === 0 ? "files" : folders === named ? "folders" : "files and folders";
  return `${n === named ? "all" : n === 0 ? "none of the" : `${n} of the`} ${named} ${what} it names`;
}
