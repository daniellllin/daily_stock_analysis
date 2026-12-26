// Chinese script preference for the zh UI: Simplified (hans, default) or Traditional (hant).
// Traditional is applied by converting rendered text (see i18n/traditionalDom.ts), so UI copy,
// reports and API data all follow it without duplicating the zh dictionary.

export type ChineseScript = 'hans' | 'hant';

export const CHINESE_SCRIPT_STORAGE_KEY = 'dsa.chineseScript';

const TRADITIONAL_LOCALE = /^zh[-_](tw|hk|mo|hant)/i;

export function normalizeChineseScript(value?: string | null): ChineseScript | null {
  return value === 'hans' || value === 'hant' ? value : null;
}

export function resolveInitialChineseScript({
  storage,
  navigatorLike,
}: {
  storage?: Storage | null;
  navigatorLike?: Pick<Navigator, 'language' | 'languages'> | null;
} = {}): ChineseScript {
  try {
    const stored = normalizeChineseScript(storage?.getItem(CHINESE_SCRIPT_STORAGE_KEY));
    if (stored) {
      return stored;
    }
  } catch {
    // Storage unavailable: fall back to the browser locale.
  }
  const candidates = [
    ...(Array.isArray(navigatorLike?.languages) ? navigatorLike?.languages ?? [] : []),
    navigatorLike?.language,
  ].filter((language): language is string => Boolean(language));
  const firstChinese = candidates.find((language) => language.toLowerCase().startsWith('zh'));
  return firstChinese && TRADITIONAL_LOCALE.test(firstChinese) ? 'hant' : 'hans';
}

export function getRuntimeInitialChineseScript(): ChineseScript {
  if (typeof window === 'undefined') {
    return 'hans';
  }
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null;
  }
  return resolveInitialChineseScript({ storage, navigatorLike: window.navigator });
}

export function persistChineseScript(script: ChineseScript): void {
  try {
    window.localStorage.setItem(CHINESE_SCRIPT_STORAGE_KEY, script);
  } catch {
    // Ignore storage failures; the in-memory preference still applies.
  }
}

type Listener = () => void;
let currentScript: ChineseScript | null = null;
const listeners = new Set<Listener>();

export function getChineseScript(): ChineseScript {
  if (currentScript === null) {
    currentScript = getRuntimeInitialChineseScript();
  }
  return currentScript;
}

export function setChineseScript(script: ChineseScript): void {
  currentScript = script;
  persistChineseScript(script);
  listeners.forEach((listener) => listener());
}

export function subscribeChineseScript(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
