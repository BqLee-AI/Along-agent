#!/usr/bin/env node
// Migration scan (D5 + sequence continuity from 0000 + Drizzle journal consistency + S0 frozen aliases).
// Zero npm dependencies: node stdlib only.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? process.cwd();
const dir = join(root, 'infra/migrations');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

const failures = [];
if (files.length === 0) failures.push('infra/migrations: no .sql files');

// 1. Sequential 4-digit migration numbering starting at 0000 with no duplicates or gaps.
let expected = 0;
const seen = new Set();
for (const f of files) {
  const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(f);
  if (!match) {
    failures.push(`${f}: expected 0000_name.sql format`);
    continue;
  }
  const seq = match[1];
  if (seen.has(seq)) {
    failures.push(`${f}: duplicate migration sequence ${seq}`);
    continue;
  }
  seen.add(seq);
  const num = Number(seq);
  if (num !== expected) {
    failures.push(`${f}: expected sequence ${String(expected).padStart(4, '0')}, got ${seq}`);
  }
  expected = num + 1;
}

// 2. Drizzle meta/_journal.json must stay aligned with disk SQL files.
const journalPath = join(dir, 'meta/_journal.json');
if (!existsSync(journalPath)) {
  failures.push('infra/migrations/meta/_journal.json: missing journal file');
} else {
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  } catch {
    failures.push('infra/migrations/meta/_journal.json: invalid JSON');
  }
  if (journal) {
    const entries = Array.isArray(journal.entries) ? journal.entries : null;
    if (!entries) {
      failures.push('infra/migrations/meta/_journal.json: entries must be an array');
    } else {
      const journalTags = entries.map((e, i) => {
        if (e?.idx !== i) {
          failures.push(`meta/_journal.json: entry ${i} expected idx ${i}, got ${e?.idx}`);
        }
        return typeof e?.tag === 'string' ? `${e.tag}.sql` : '';
      });
      const diskSet = new Set(files);
      const journalSet = new Set(journalTags);
      for (const f of files) {
        if (!journalSet.has(f)) {
          failures.push(`meta/_journal.json: missing entry for ${f}`);
        }
      }
      for (const tag of journalTags) {
        if (!diskSet.has(tag)) {
          failures.push(`meta/_journal.json: references missing file ${tag}`);
        }
      }
    }
  }
}

// 3. D5 append-only static gate: forbid UPDATE/DELETE DML against task_events (trigger DDL allowed).
const banned = ['outbox_events', 'schedule_confirmed', 'SERVICE_NOT_READY', 'C-XXXX'];
for (const f of files) {
  const text = readFileSync(join(dir, f), 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('--')) continue;
    if (
      /\bUPDATE\s+task_events\b/i.test(trimmed) ||
      /\bDELETE\s+FROM\s+task_events\b/i.test(trimmed)
    ) {
      failures.push(`${f}: task_events UPDATE/DELETE is forbidden (append-only)`);
    }
  }
  // 4. S0 frozen aliases must not appear in shipped migrations.
  for (const word of banned) {
    if (text.includes(word)) failures.push(`${f}: banned S0 name ${word}`);
  }
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('migrations scan ok');
