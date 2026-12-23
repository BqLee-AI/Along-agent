#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Required critical Web Playwright E2E journeys; every listed case must execute exactly once. */
export const REQUIRED_WEB_E2E_JOURNEYS = [
  'signs in with cookie and CSRF enforcement, then recovers read-only access after 401 session revocation',
  'streams incremental SSE deltas live in a new conversation and restores persisted history on reload',
  'creates an explicit reminder directly, verifies it in task list and detail, and cancels it explicitly',
  'reviews frozen document proposals on the standalone approval page for both approve-and-resume and explicit reject',
  'keeps an in-flight Run alive across workspace tab switches and cancels it cleanly on explicit stop',
  'manages MCP and Skill declarations, binds only selectable tools, and restores actual tool usage',
];

function decodeXmlAttr(value) {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function parseAttributes(raw) {
  const attrs = {};
  for (const match of raw.matchAll(/([A-Za-z_][A-Za-z0-9_:-]*)="([^"]*)"/g)) {
    attrs[match[1]] = decodeXmlAttr(match[2]);
  }
  return attrs;
}

/**
 * Verifies a Bun JUnit XML report from `apps/web/e2e/` fails closed on:
 * - empty / malformed reports or zero executed testcases;
 * - any skipped, failed, or errored testcase;
 * - missing or duplicated required journeys.
 */
export function verifyWebE2eJunit(xml, required = REQUIRED_WEB_E2E_JOURNEYS) {
  if (typeof xml !== 'string' || !xml.includes('<testsuites')) {
    throw new Error('Invalid or empty Web E2E JUnit report');
  }
  const cases = [];
  const tagRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(tagRe)) {
    const attrs = parseAttributes(match[1] ?? '');
    const body = match[2] ?? '';
    cases.push({
      name: attrs.name ?? '',
      skipped: /<skipped\b/.test(body),
      failed: /<(?:failure|error)\b/.test(body),
    });
  }
  if (cases.length === 0) {
    throw new Error('Web E2E JUnit report recorded zero testcases');
  }
  const skipped = cases.filter((item) => item.skipped).map((item) => item.name);
  if (skipped.length > 0) {
    throw new Error(`Web E2E journeys were skipped: ${skipped.join(', ')}`);
  }
  const failed = cases.filter((item) => item.failed).map((item) => item.name);
  if (failed.length > 0) {
    throw new Error(`Web E2E journeys failed: ${failed.join(', ')}`);
  }

  const counts = new Map();
  for (const item of cases) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  const missing = required.filter((name) => !counts.has(name));
  if (missing.length > 0) {
    throw new Error(`Missing required Web E2E journeys: ${missing.join(', ')}`);
  }
  const duplicated = required.filter((name) => (counts.get(name) ?? 0) !== 1);
  if (duplicated.length > 0) {
    throw new Error(`Duplicate required Web E2E journeys: ${duplicated.join(', ')}`);
  }
  return { total: cases.length, passed: required.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reportPath = process.argv[2];
  if (!reportPath) {
    console.error('Usage: node scripts/ci/verify-web-e2e-report.mjs <junit-xml-path>');
    process.exit(1);
  }
  const summary = verifyWebE2eJunit(readFileSync(reportPath, 'utf8'));
  console.log(
    `Web E2E JUnit verified: ${summary.passed}/${REQUIRED_WEB_E2E_JOURNEYS.length} required journeys passed (${summary.total} total, 0 skipped, 0 failed).`,
  );
}
