// github-slugger 1.5.0 ships no types: just what headings.ts uses.
declare module "github-slugger" {
  export default class GithubSlugger {
    /** A slug for `value` this slugger hasn't returned before, lowercased unless `maintainCase`. */
    slug(value: string, maintainCase?: boolean): string;
    reset(): void;
  }
}
