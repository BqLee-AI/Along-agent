import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS_DIR = path.join(ROOT, 'infra/migrations');

/**
 * Strip Drizzle-emitted `"public".` qualifiers outside single-quoted string literals,
 * dollar-quoted bodies, and SQL comments so migrations execute identically under
 * isolated `search_path = integration_<uuid>, pg_catalog` schemas.
 */
function stripPublicSchemaQualifier(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    // Line comment
    if (sql[i] === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    // Block comment
    if (sql[i] === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    // Single-quoted literal
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    // Dollar-quoted literal ($$...$$ or $tag$...$tag$)
    if (sql[i] === '$') {
      const tagMatch = /^\$[a-zA-Z_][a-zA-Z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += sql.slice(i, end + tag.length);
          i = end + tag.length;
          continue;
        }
      }
    }
    // Strip `"public".` qualifier emitted by drizzle-kit
    if (sql.startsWith('"public".', i)) {
      i += '"public".'.length;
      continue;
    }
    out += sql[i];
    i++;
  }
  return out;
}

/**
 * Ensure `CREATE [UNIQUE] INDEX` statements run before `ALTER TABLE ... FOREIGN KEY`
 * so PostgreSQL accepts foreign keys backed by unique indexes.
 */
function orderIndexesBeforeForeignKeys(sql: string): string {
  const sep = '--> statement-breakpoint';
  if (!sql.includes(sep)) return sql;
  const parts = sql
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
  const fks: string[] = [];
  const rest: string[] = [];
  for (const stmt of parts) {
    if (/^ALTER\s+TABLE\s+[\s\S]*\bADD\s+CONSTRAINT\b[\s\S]*\bFOREIGN\s+KEY\b/i.test(stmt)) {
      fks.push(stmt);
    } else {
      rest.push(stmt);
    }
  }
  if (fks.length === 0) return sql;
  return [...rest, ...fks].join(`\n${sep}\n`) + '\n';
}

function main() {
  const before = new Set(readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')));
  const args = process.argv.slice(2);
  const result = spawnSync(
    process.execPath,
    ['x', '--no-install', 'drizzle-kit', 'generate', '--config', 'drizzle.config.ts', ...args],
    {
      cwd: ROOT,
      stdio: 'inherit',
    },
  );
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }

  for (const name of readdirSync(MIGRATIONS_DIR)) {
    if (!name.endsWith('.sql') || before.has(name)) continue;
    const filePath = path.join(MIGRATIONS_DIR, name);
    const raw = readFileSync(filePath, 'utf8');
    const cleaned = orderIndexesBeforeForeignKeys(stripPublicSchemaQualifier(raw));
    if (cleaned !== raw) {
      writeFileSync(filePath, cleaned, 'utf8');
      console.log(`normalized schema qualifiers and FK order in infra/migrations/${name}`);
    }
  }
}

main();
