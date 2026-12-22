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

if (watch) {
  await Promise.all([hostCtx.watch(), webCtx.watch(), bridgeCtx.watch()]);
  console.log('[esbuild] watching…');
} else {
  await Promise.all([hostCtx.rebuild(), webCtx.rebuild(), bridgeCtx.rebuild()]);
  await Promise.all([hostCtx.dispose(), webCtx.dispose(), bridgeCtx.dispose()]);
  console.log('[esbuild] build complete');
}
