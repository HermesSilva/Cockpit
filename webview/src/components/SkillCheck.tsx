import { useState } from 'react';
import type { Translator } from '../i18n';
import type { SkillIssue } from '../../../shared/protocol';
import { send } from '../vscodeApi';

interface Props {
  t: Translator;
  issues?: SkillIssue[];
  canFix: boolean; // the active tab's agent is installed and signed in
}

// The Hub's notice about skills that break a limit of one of the agents. It only asks: the
// host measures, and the fix is a conversation with the agent of the active tab.
export function SkillCheck({ t, issues, canFix }: Props) {
  // Dismissed for THIS set of problems: a new one brings the notice back.
  const key = (issues ?? []).map((i) => `${i.file}|${i.rule}|${i.value ?? ''}`).join('\n');
  const [dismissed, setDismissed] = useState<string>();
  if (!issues?.length || dismissed === key) return null;
  return (
    <section className="hub-migration hub-skillcheck">
      <strong>{t('skillcheck.title')}</strong>
      <div>{t('skillcheck.intro')}</div>
      <ul>
        {issues.map((i) => (
          <li key={`${i.file}|${i.rule}`}>
            <code title={i.file}>{i.skill}</code> {t(`skillcheck.rule.${i.rule}`, i.value ?? '', i.limit ?? '')}
          </li>
        ))}
      </ul>
      <div role="status">{t('skillcheck.ask')}</div>
      <div className="hub-migration-actions">
        <button
          type="button"
          disabled={!canFix}
          onClick={() => {
            setDismissed(key); // the conversation is open: the notice has done its part
            send({ kind: 'fixSkills' });
          }}
        >
          {t('skillcheck.allow')}
        </button>
        <button type="button" onClick={() => setDismissed(key)}>
          {t('migration.later')}
        </button>
      </div>
    </section>
  );
}
