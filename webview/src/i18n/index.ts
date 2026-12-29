// The webview's i18n layer. Runtime locale switching, interpolation {0}, {1}…
import { en, type Strings } from './en';
import { ptBR } from './pt-br';
import { es } from './es';
import { agentInfo, fillAgent } from '../util/engines';

export type LocaleId = 'en' | 'pt-BR' | 'es';

// Catálogo parcial: chaves novas entram só em `en` e as demais localidades caem
// no fallback abaixo (`table[key] ?? en[key]`) em vez de travar o typecheck.
const catalogs: Record<LocaleId, Partial<Strings>> = {
  en,
  'pt-BR': ptBR,
  es,
};

export function normalizeLocale(raw: string | undefined): LocaleId {
  if (!raw) return 'en';
  const own = raw.toLowerCase().slice(0, 2);
  return own === 'pt' ? 'pt-BR' : own === 'es' ? 'es' : 'en';
}

/**
 * `engine`: on a tab of another agent (Codex, Antigravity, Copilot), texts that name the agent
 * come from their `<key>.agent` variant, with that agent's words filled in.
 */
export function createTranslator(localeRaw: string | undefined, engine?: string) {
  const locale = normalizeLocale(localeRaw);
  const table = catalogs[locale];
  const agent = agentInfo(engine);
  return function t(key: keyof Strings, ...args: (string | number)[]): string {
    const variant = `${key}.agent` as keyof Strings;
    let s: string =
      (agent ? (table[variant] ?? en[variant]) : undefined) ?? table[key] ?? en[key] ?? String(key);
    if (agent) s = fillAgent(s, agent);
    args.forEach((a, i) => {
      s = s.replace(new RegExp(`\\{${i}\\}`, 'g'), String(a));
    });
    return s;
  };
}

export type Translator = ReturnType<typeof createTranslator>;
