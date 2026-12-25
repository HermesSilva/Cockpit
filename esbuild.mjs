// Build pipeline para a extensão (host Node) e o webview (React/browser).
// Uso: node esbuild.mjs [--watch] [--production]
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  define: {
    'process.env.NODE_ENV': production ? '"production"' : '"development"',
  },
};

// 1) Host da extensão — roda no Node do VS Code; 'vscode' é externo.
const hostCtx = await esbuild.context({
  ...common,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  // 'vscode' é provido pelo host. bufferutil/utf-8-validate são deps NATIVAS
  // OPCIONAIS do 'ws' (require em try/catch); externaliza p/ não quebrar o bundle.
  external: ['vscode', 'bufferutil', 'utf-8-validate'],
});

// 2) Webview — React, roda no browser do webview.
const webCtx = await esbuild.context({
  ...common,
  entryPoints: ['webview/src/main.tsx'],
  outfile: 'dist/webview/main.js',
  platform: 'browser',
  format: 'iife',
  jsx: 'automatic',
  loader: { '.css': 'css' },
});

// 3) Codex bridge — a standalone Node process that speaks stream-json to the host and JSON-RPC
//    to `codex app-server` (see shared/codex/bridge.ts). Its own file because it is spawned, not
//    imported; the Visual Studio port builds the same source.
const bridgeCtx = await esbuild.context({
  ...common,
  entryPoints: ['shared/codex/bridge.ts'],
  outfile: 'dist/codex-bridge.js',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
});

// 4) ACP bridge — the same idea for the agents that speak the Agent Client Protocol (Antigravity
//    CLI, GitHub Copilot CLI): see shared/acp/bridge.ts.
const acpCtx = await esbuild.context({
  ...common,
  entryPoints: ['shared/acp/bridge.ts'],
  outfile: 'dist/acp-bridge.js',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
});

const all = [hostCtx, webCtx, bridgeCtx, acpCtx];
if (watch) {
  await Promise.all(all.map((c) => c.watch()));
  console.log('[esbuild] watching…');
} else {
  await Promise.all(all.map((c) => c.rebuild()));
  await Promise.all(all.map((c) => c.dispose()));
  console.log('[esbuild] build complete');
}
