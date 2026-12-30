import { expect, test } from 'bun:test';
import { verifyJunit } from '../ci/verify-junit.mjs';

const objects = 'object-storage.test.ts';
const workspaces = 'cloud-workspaces.test.ts';
const verifyStorageReport = (xml: string, files: string[]) =>
  verifyJunit(xml, files, 'storage tests', true);

function suite(file: string, results: string[]) {
  return `<testsuite file="${file}" tests="${results.length}" failures="0" skipped="0">
    ${results.map((result) => `<testcase file="${file}" ${result}`).join('\n')}
  </testsuite>`;
}

function report(tests: number, ...suites: string[]) {
  return `<?xml version="1.0" encoding="UTF-8"?>
  <testsuites tests="${tests}" failures="0" skipped="0">${suites.join('')}</testsuites>`;
}

const pass = 'name="passes" />';

test('a passing file does not satisfy a different selected file', () => {
  const xml = report(1, suite(objects, [pass]));
  expect(verifyStorageReport(xml, [objects])).toEqual({ total: 1, passed: 1 });
  expect(() => verifyStorageReport(xml, [objects, workspaces])).toThrow(
    'Missing required storage tests: cloud-workspaces.test.ts',
  );
});

test('both selected files may have any positive number of passing cases', () => {
  const xml = report(3, suite(objects, [pass, pass]), suite(workspaces, [pass]));
  expect(verifyStorageReport(xml, [objects, workspaces])).toEqual({ total: 3, passed: 2 });
  expect(() => verifyStorageReport(xml, [objects])).toThrow('Unexpected storage tests test file');
});

test('rejects a file with passing cases if a selected storage test was skipped', () => {
  const xml = report(2, suite(objects, [pass, 'name="missing config"><skipped/></testcase>']));
  expect(() => verifyStorageReport(xml, [objects])).toThrow('storage tests were skipped');
});

test('zero executed cases cannot satisfy a selected file', () => {
  expect(() => verifyStorageReport(report(0, suite(objects, [])), [objects])).toThrow(
    'storage tests report recorded zero testcases',
  );
});
