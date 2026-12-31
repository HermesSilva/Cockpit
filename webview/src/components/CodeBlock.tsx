import { useContext, useMemo, useState } from 'react';
import { TranslatorContext } from '../i18n/context';
import { highlightCode } from '../util/highlight';

interface Props {
  code: string;
  language?: string;
  lineNumbers?: (number | null)[];
}

export function CodeBlock({ code, language, lineNumbers }: Props) {
  const { html, language: detected } = useMemo(
    () => highlightCode(code, language),
    [code, language],
  );
  const t = useContext(TranslatorContext);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <pre className="md-code">
      <button type="button" className="code-copy" onClick={copy} title={t('common.copy')} aria-label={t('common.copy')}>
        {copied ? '✓' : '⧉'}
      </button>
      {detected && <span className="code-lang">{detected}</span>}
      <div className="code-row">
        {lineNumbers && lineNumbers.length > 0 && (
          <div className="code-gutter" aria-hidden="true">
            {lineNumbers.map((n, i) => (
              <span key={i}>{n ?? ''}</span>
            ))}
          </div>
        )}
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </pre>
  );
}
