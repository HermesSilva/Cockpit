// Locale resolution on the host side (notifications via vscode.l10n).
import * as vscode from 'vscode';

export type LocaleId = 'pt-BR' | 'en' | 'es';

/** Inside the Tootega Cube IDE the panel speaks the language of the IDE: the setting counts only elsewhere. */
export const inTootegaIde = (): boolean => vscode.env.uriScheme === 'tootega-cube-ide';

export function resolveLocale(): LocaleId {
  const cfg = inTootegaIde() ? 'auto' : vscode.workspace.getConfiguration('tootega').get<string>('language', 'auto');
  const raw = cfg && cfg !== 'auto' ? cfg : vscode.env.language;
  const own = raw?.toLowerCase().slice(0, 2);
  return own === 'pt' ? 'pt-BR' : own === 'es' ? 'es' : 'en';
}

/** The text of this locale, where the three are written side by side. */
export const say = (en: string, pt: string, es: string): string => ({ en, 'pt-BR': pt, es })[resolveLocale()];
