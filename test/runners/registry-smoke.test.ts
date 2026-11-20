import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createRunnerRegistry } from '../../src/server/runners/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CLAUDE = path.join(__dirname, 'fixtures', 'mock-claude.mjs');
const MOCK_APP_SERVER = path.join(__dirname, 'fixtures', 'mock-app-server.mjs');
const MOCK_AGY = path.join(__dirname, 'fixtures', 'mock-agy.mjs');

describe('RunnerRegistry & non-destructive local CLI smoke checks', () => {
  it('registers all 4 runners, lists health/models, refreshes, and disposes warm handles cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-reg-test-'));
    const prevMode = process.env.MOCK_APP_SERVER_MODE;
    process.env.MOCK_APP_SERVER_MODE = 'codex';

    try {
      const registry = createRunnerRegistry({
        runtimeDir: tmpDir,
        commandOverrides: {
          claude: MOCK_CLAUDE,
          codex: MOCK_APP_SERVER,
          agy: MOCK_AGY,
          traex: path.join(tmpDir, 'non-existent-traex-bin'),
        },
      });

      const all = await registry.listAll({ force: true });
      expect(all.map((r) => r.id)).toEqual(['claude', 'codex', 'agy', 'traex']);

      const claude = all.find((r) => r.id === 'claude')!;
      expect(claude.health.available).toBe(true);
      expect(claude.capabilities.midTurnSteer).toBe(true);

      const traex = all.find((r) => r.id === 'traex')!;
      expect(traex.health.available).toBe(false);
      expect(traex.health.error).toContain('Command not found');

      // Warm up a codex handle and verify disposeAll() reaps it
      const codexHandle = registry.get('codex').createHandle('reg-sess-1');
      const gen = codexHandle.runTurn(
        { prompt: 'ping', cwd: tmpDir, addDirs: [] },
        new AbortController().signal,
      );
      while (!(await gen.next()).done) {
        // drain
      }
      expect(codexHandle.isAlive?.()).toBe(true);

      await registry.disposeAll();
      expect(codexHandle.isAlive?.()).toBe(false);
    } finally {
      if (prevMode === undefined) delete process.env.MOCK_APP_SERVER_MODE;
      else process.env.MOCK_APP_SERVER_MODE = prevMode;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('performs non-destructive live read-only health & catalog checks against locally installed CLIs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-live-smoke-'));
    try {
      const registry = createRunnerRegistry({ runtimeDir: tmpDir });
      const infos = await registry.listAll();
      expect(infos.map((i) => i.id)).toEqual(['claude', 'codex', 'agy', 'traex']);

      const byId = Object.fromEntries(infos.map((i) => [i.id, i]));
      // Locally installed claude, codex, agy should report versions cleanly without mutating state
      expect(byId.claude?.health.version).toBeTruthy();
      expect(byId.codex?.health.version).toBeTruthy();
      expect(byId.agy?.health.version).toBeTruthy();
      expect(byId.claude?.models.length).toBeGreaterThan(0);
      expect(byId.codex?.models.length).toBeGreaterThan(0);
      expect(byId.agy?.models.length).toBeGreaterThan(0);

      // traex is not installed locally; must gracefully report available: false without throwing
      expect(byId.traex?.health.available).toBe(false);
      await registry.disposeAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
