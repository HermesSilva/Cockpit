// Every text of the page in every language: one that is missing falls back to English in silence.
import { describe, expect, it } from 'vitest';
import { en } from '../webview/src/i18n/en';
import { es } from '../webview/src/i18n/es';
import { ptBR } from '../webview/src/i18n/pt-br';

const values = (s: string) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort().join();

describe('the texts of the page', () => {
  const texts = en as Record<string, string>;
  it.each([['pt-BR', ptBR], ['es', es]] as [string, Record<string, string>][])('are all in %s, with the same values', (_, own) => {
    expect(Object.keys(texts).filter((k) => !own[k])).toEqual([]);
    expect(Object.keys(own).filter((k) => texts[k] === undefined)).toEqual([]);
    expect(Object.keys(texts).filter((k) => values(own[k]) !== values(texts[k]))).toEqual([]);
  });
});
