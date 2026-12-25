#!/usr/bin/env node
// Check local inline Markdown destinations, not fragment names or remote availability.
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? process.cwd());
const sources = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'AGENTS.md',
  'THIRD_PARTY_NOTICES.md',
  'docs/**/*.md',
  'openspec/README.md',
  'openspec/specs/**/*.md',
  'apps/*/README.md',
  'apps/*/AGENTS.md',
  'packages/*/README.md',
  'packages/AGENTS.md',
  'infra/migrations/README.md',
];

function* links(text) {
  let fence = '';
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      // A shorter run inside a fenced example is literal Markdown, not its closing fence.
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const prose = line.replace(/(`+)[^`]*?\1/g, '');
    // Inline code may also be the entire link label. Keep the brackets in the match.
    const inline = /\[[^\]]*\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^()]*\))+))(?:\s+"[^"]*")?\s*\)/g;
    for (const match of prose.matchAll(inline)) {
      const target = match[1] ?? match[2];
      if (/^(?:[a-z][\w+.-]*:|\/|#)/i.test(target)) continue;
      const path = target.split(/[?#]/, 1)[0];
      if (path) yield { line: index + 1, target, path };
    }
  }
}

let checked = 0;
let broken = 0;
for (const source of globSync(sources, { cwd: root, exclude: ['docs/archive/**'] })) {
  const file = resolve(root, source);
  for (const { line, target, path } of links(readFileSync(file, 'utf8'))) {
    checked++;
    let decoded;
    try {
      decoded = decodeURIComponent(path);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
    if (decoded && existsSync(resolve(dirname(file), decoded))) continue;
    console.error(`${source}:${line}: broken link: ${target}`);
    broken++;
  }
}
console.log(`docs links: ${checked} checked, ${broken} broken`);
if (broken) process.exitCode = 1;
