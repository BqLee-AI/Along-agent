#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { verifyJunit } from './verify-junit.mjs';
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

export function verifyWebE2eJunit(xml, required = REQUIRED_WEB_E2E_JOURNEYS) {
  return verifyJunit(xml, required, 'Web E2E journeys');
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
