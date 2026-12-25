import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertD8Report, d8ConsumerCases } from '../d8-contracts.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = join(root, 'scripts', 'd8-contracts.mjs');
const defaultCasesFile = join(root, 'ci', 'd8-cases.json');
const targets: string[] = [];
const cases = ['D8.required.local', 'D8.required.http'];

afterEach(() => {
  for (const target of targets.splice(0)) rmSync(target, { recursive: true, force: true });
});

function tempDir() {
  const target = mkdtempSync(join(tmpdir(), 'along-d8-report-'));
  targets.push(target);
  return target;
}

function writeCases(target: string, value: unknown = cases) {
  const path = join(target, 'd8-cases.json');
  writeFileSync(path, JSON.stringify(value));
  return path;
}

// Synthetic XML tests only the report consumer. Real native evidence comes from test:contracts.
function writeReport(target: string, entries: string[], tail = '</testsuite></testsuites>') {
  const path = join(target, 'report.xml');
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${entries.length}"><testsuite>${entries.join('')}${tail}`,
  );
  return path;
}

function runCli(reportPath?: string, casesPath?: string) {
  const args = [script];
  if (reportPath !== undefined) args.push(reportPath);
  if (casesPath !== undefined) args.push(casesPath);
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

const passed = (id: string) => `<testcase name="${id}" classname="" />`;

describe('D8 required consumer ID list', () => {
  it('validates the checked-in ci/d8-cases.json list', () => {
    const ids = JSON.parse(readFileSync(defaultCasesFile, 'utf8'));
    expect(d8ConsumerCases(ids)).toEqual(ids);
    expect(ids.length).toBeGreaterThan(0);
  });

  it.each([
    ['absent', undefined],
    ['empty', []],
    ['not an array', 'D8.required.local'],
    ['invalid ID', ['healthz']],
    ['duplicate', [cases[0], cases[0]]],
  ] as const)('rejects %s required consumer identities', (_name, invalid) => {
    expect(() => d8ConsumerCases(invalid)).toThrow('D8');
  });
});

describe('D8 JUnit report consumer (CLI + direct API)', () => {
  it('accepts a complete report via the CLI default cases list', () => {
    const target = tempDir();
    const ids = JSON.parse(readFileSync(defaultCasesFile, 'utf8')) as string[];
    const result = runCli(writeReport(target, ids.map(passed)));
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain(`D8 current report verified: ${ids.length} cases`);
  });

  it('requires a report path argument', () => {
    const result = runCli();
    expect(result.code).toBe(1);
    expect(result.output).toContain('Usage:');
  });

  it('rejects a missing report file', () => {
    const target = tempDir();
    const result = runCli(join(target, 'not-produced.xml'), writeCases(target));
    expect(result.code).toBe(1);
    expect(result.output).toContain('D8');
  });

  it('rejects a report that only ran the local consumer', () => {
    const target = tempDir();
    const result = runCli(writeReport(target, [passed(cases[0]!)]), writeCases(target));
    expect(result.code).toBe(1);
    expect(result.output).toContain(cases[1]!);
  });

  for (const state of ['skipped', 'failure', 'error']) {
    it(`rejects a ${state} required consumer even when the other passed`, () => {
      const target = tempDir();
      const path = writeReport(target, [
        passed(cases[0]!),
        `<testcase name="${cases[1]}"><${state} /></testcase>`,
      ]);
      const result = runCli(path, writeCases(target));
      expect(result.code).toBe(1);
      expect(result.output).toContain(cases[1]!);
    });
  }

  it('rejects duplicate required consumer identities instead of counting two passes', () => {
    const target = tempDir();
    const path = writeReport(target, [passed(cases[0]!), passed(cases[0]!), passed(cases[1]!)]);
    const result = runCli(path, writeCases(target));
    expect(result.code).toBe(1);
    expect(result.output).toContain(cases[0]!);
  });

  it('rejects a truncated report with apparently passed cases', () => {
    const target = tempDir();
    const result = runCli(writeReport(target, cases.map(passed), ''), writeCases(target));
    expect(result.code).toBe(1);
    expect(result.output).toContain('D8');
  });

  it('rejects malformed nesting rather than extracting passing testcase substrings', () => {
    const target = tempDir();
    const path = writeReport(target, cases.map(passed), '</wrong></testsuites>');
    const result = runCli(path, writeCases(target));
    expect(result.code).toBe(1);
    expect(result.output).toContain('D8');
  });

  it('rejects mismatched tests count and trailing non-whitespace content', () => {
    const mismatch = `<?xml version="1.0" encoding="UTF-8"?><testsuites tests="1"><testsuite>${cases.map(passed).join('')}</testsuite></testsuites>`;
    expect(() => assertD8Report(mismatch, cases)).toThrow('malformed or incomplete');

    const trailing = `<?xml version="1.0" encoding="UTF-8"?><testsuites tests="2"><testsuite>${cases.map(passed).join('')}</testsuite></testsuites>garbage`;
    expect(() => assertD8Report(trailing, cases)).toThrow('malformed or incomplete');
  });
});
