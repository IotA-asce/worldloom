import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const cli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));

function temporary(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'worldloom-cli-help-'));
  try { run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

function invoke(directory: string, flag: string) {
  return spawnSync(process.execPath, [
    '--no-warnings=ExperimentalWarning', '--import', import.meta.resolve('tsx'),
    cli, 'run', flag, '--config', join(directory, 'malformed.yaml'),
  ], {
    cwd: directory,
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

describe('CLI help short-circuits command setup', () => {
  for (const flag of ['--help', '-h']) {
    it(`prints usage for run ${flag} before reading config or starting an environment`, () => temporary((directory) => {
      writeFileSync(join(directory, 'malformed.yaml'), 'environment: [\n');
      const result = invoke(directory, flag);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Usage:/);
      assert.doesNotMatch(result.stdout + result.stderr, /cannot parse YAML|127\.0\.0\.1:8765|Could not start/);
    }));
  }
});
