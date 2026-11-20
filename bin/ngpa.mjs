#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const builtMain = path.join(repoRoot, 'dist', 'server', 'server', 'main.js');
const srcMain = path.join(repoRoot, 'src', 'server', 'main.ts');
const cliArgs = process.argv.slice(2);

function runChild(cmd, args) {
  const child = spawn(cmd, args, {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
  child.on('error', (err) => {
    console.error(`[ngpa] Failed to launch daemon: ${err.message}`);
    process.exit(1);
  });
}

if (fs.existsSync(builtMain)) {
  runChild(process.execPath, [builtMain, ...cliArgs]);
} else {
  const localTsx = path.join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
  );
  if (fs.existsSync(localTsx)) {
    runChild(localTsx, [srcMain, ...cliArgs]);
  } else {
    runChild(process.execPath, ['--import', 'tsx', srcMain, ...cliArgs]);
  }
}
