// The reader's colour theme: the system's, or light or dark whatever the system says. Kept in
// localStorage (a preference, no page text), and set as `data-theme` on <html>, which
// theme.css reads beside `prefers-color-scheme`.

export type ThemeChoice = "system" | "light" | "dark";
export const THEME_KEY = "docsworth.theme";
const CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];

/** localStorage, or null where the browser blocks it (reading it can throw). */
function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function savedTheme(): ThemeChoice {
  try {
    const v = storage()?.getItem(THEME_KEY);
    return CHOICES.includes(v as ThemeChoice) ? (v as ThemeChoice) : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(choice: ThemeChoice, root: HTMLElement = document.documentElement): void {
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  // The bars a phone draws round the installed app go with it (packages/web's index.html).
  for (const bars of document.querySelectorAll<HTMLMetaElement>("meta[name=theme-color][data-for]")) {
    const theme = bars.dataset.for;
    bars.media = choice === "system" ? `(prefers-color-scheme: ${theme})` : theme === choice ? "all" : "not all";
  }
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    if (choice === "system") storage()?.removeItem(THEME_KEY);
    else storage()?.setItem(THEME_KEY, choice);
  } catch {
    /* blocked storage: the choice lasts until the tab reloads */
  }
  applyTheme(choice);
}

/** The choice after `c`: system, light, dark, and round again. */
export const nextTheme = (c: ThemeChoice): ThemeChoice => CHOICES[(CHOICES.indexOf(c) + 1) % CHOICES.length]!;
