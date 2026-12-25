// Expansão do texto do usuário injetado no system prompt.
// A regra que importa: nunca descrever para o agente um shell/pasta que não existe aqui.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  expandTemplate,
  buildSystemPrompt,
  buildVars,
  platformTemplate,
  resetEnvCache,
  POSIX_DEFAULT_TEMPLATE,
} from '../src/cli/SystemPromptTemplate';

/** The default published in package.json — written for Windows. */
const PUBLISHED: string = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
  .contributes.configuration.properties['tootega.systemPrompt.text'].default;

/** What detectEnv() reports on macOS/Linux. */
const POSIX_ENV = { defaultShell: 'zsh', gitBash: false, winPathStyle: 'POSIX (/home/...)' };

const TABLE = [
  '| Shell | Quando |',
  '|-------|--------|',
  '| ${defaultShell} (DEFAULT) | tudo |',
  '| Git Bash | ${projectPathGitBash} |',
  '${wslRow}',
].join('\n');

describe('expandTemplate', () => {
  it('substitui o que existe', () => {
    const out = expandTemplate('shell: ${defaultShell}', { defaultShell: 'PowerShell 7.4.6' });
    expect(out).toBe('shell: PowerShell 7.4.6');
  });

  // Uma linha de tabela sobre WSL numa máquina sem WSL induz o agente ao erro:
  // some inteira em vez de virar uma linha vazia ou um "${wslRow}" cru.
  it('remove a LINHA inteira quando a dependência não existe', () => {
    const out = expandTemplate(TABLE, {
      defaultShell: 'pwsh',
      projectPathGitBash: undefined, // sem Git Bash
      wslRow: undefined, // sem WSL
    });
    expect(out).toContain('| pwsh (DEFAULT) | tudo |');
    expect(out).not.toContain('Git Bash');
    expect(out).not.toContain('${');
    expect(out.split('\n')).toHaveLength(3); // cabeçalho + separador + default
  });

  it('mantém as linhas quando tudo existe', () => {
    const out = expandTemplate(TABLE, {
      defaultShell: 'pwsh',
      projectPathGitBash: '/d/proj',
      wslRow: '| WSL (Ubuntu) | Linux |',
    });
    expect(out).toContain('/d/proj');
    expect(out).toContain('WSL (Ubuntu)');
  });

  // Não inventamos valor para o que não conhecemos: fica visível para o usuário corrigir.
  it('preserva placeholder desconhecido', () => {
    expect(expandTemplate('x ${naoExiste} y', { defaultShell: 'pwsh' })).toBe('x ${naoExiste} y');
  });

  it('não deixa buraco de linhas em branco onde algo foi removido', () => {
    const out = expandTemplate('a\n${some}\n\n\nb', { some: undefined });
    expect(out).toBe('a\n\nb');
  });
});

describe('buildSystemPrompt', () => {
  it('vazio/desligado não injeta nada', () => {
    expect(buildSystemPrompt(undefined, 'D:\\p')).toBeUndefined();
    expect(buildSystemPrompt('   ', 'D:\\p')).toBeUndefined();
  });

  // Determinístico: não depende de esta máquina ter (ou não) WSL/Git Bash.
  it('template que some por inteiro não vira string vazia', () => {
    expect(expandTemplate('${x}', { x: undefined })).toBe('');
  });

  it('resolve o caminho do projeto contra a máquina real', () => {
    const out = buildSystemPrompt('projeto: ${projectPathWin}', 'D:\\Tootega\\Source\\Cockpit');
    expect(out).toBe('projeto: D:\\Tootega\\Source\\Cockpit');
  });
});

describe('platformTemplate (macOS/Linux)', () => {
  it('Windows keeps the published default as is', () => {
    expect(platformTemplate(PUBLISHED, PUBLISHED, 'win32')).toBe(PUBLISHED);
  });

  it('macOS/Linux swap the untouched Windows default for the POSIX template', () => {
    expect(platformTemplate(PUBLISHED, PUBLISHED, 'darwin')).toBe(POSIX_DEFAULT_TEMPLATE);
    expect(platformTemplate(PUBLISHED, PUBLISHED, 'linux')).toBe(POSIX_DEFAULT_TEMPLATE);
    // Whitespace around the text does not make it "customized".
    expect(platformTemplate(`\n${PUBLISHED}  \n`, PUBLISHED, 'darwin')).toBe(POSIX_DEFAULT_TEMPLATE);
  });

  it('a customized text is always used as written', () => {
    expect(platformTemplate('meu texto ${os}', PUBLISHED, 'darwin')).toBe('meu texto ${os}');
  });

  it('without a published default there is nothing to swap', () => {
    expect(platformTemplate(PUBLISHED, undefined, 'darwin')).toBe(PUBLISHED);
  });
});

describe('POSIX template expansion', () => {
  const vars = buildVars('/Users/dev/projeto', POSIX_ENV);
  const out = expandTemplate(POSIX_DEFAULT_TEMPLATE, vars);

  it('resolves every placeholder that can be resolved', () => {
    const left = out.match(/\$\{(\w+)\}/g) ?? [];
    expect(left).toEqual([]);
    expect(out).toContain('| zsh (DEFAULT) | tudo | /Users/dev/projeto |');
  });

  it('describes no Windows shell or Windows temp folder as available', () => {
    expect(out).not.toMatch(/^\s*\|\s*(Git Bash|WSL|PowerShell)/m);
    expect(out).not.toMatch(/\| \$env:TEMP \|/);
    expect(out).toMatch(/\| ok \|$/m); // heredoc works in a POSIX shell
  });

  it('the BSD note appears only on macOS', () => {
    expect(out.includes('userland BSD')).toBe(process.platform === 'darwin');
  });

  it('even the Windows default drops its Git Bash row on a POSIX machine', () => {
    const win = expandTemplate(PUBLISHED, vars);
    expect(win).not.toMatch(/^\s*\|\s*Git Bash/m);
  });
});

describe.skipIf(process.platform === 'win32')('detectEnv on macOS/Linux', () => {
  it('reports no Git Bash and no WSL', () => {
    resetEnvCache();
    const v = buildVars(process.cwd());
    expect(v.projectPathGitBash).toBeUndefined();
    expect(v.wslRow).toBeUndefined();
    expect(v.defaultShell).toBe(path.basename(process.env.SHELL ?? 'bash'));
  });
});
