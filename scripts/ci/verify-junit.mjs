import { SaxesParser } from 'saxes';

// Only the current Bun invocation supplies evidence. Reports contain arbitrary test
// output, so a testcase-looking string inside a comment or CDATA is not a result.
export function verifyJunit(xml, required, label, byFile = false) {
  const parser = new SaxesParser();
  const counts = new Map();
  const stack = [];
  let total = 0;
  parser.on('opentag', ({ name, attributes }) => {
    const parent = stack.at(-1);
    if (!parent && name !== 'testsuites') throw new Error(`Invalid ${label} report`);
    if (name === 'testsuites' || name === 'testsuite') {
      if (Number(attributes.skipped) > 0) throw new Error(`${label} were skipped`);
      if (Number(attributes.errors) > 0 || Number(attributes.failures) > 0) {
        throw new Error(`${label} failed`);
      }
    }
    if (name === 'testcase') {
      if (!['testsuite', 'testsuites'].includes(parent) || !attributes.name) {
        throw new Error(`Invalid ${label} testcase`);
      }
      total++;
      const id = byFile ? attributes.file?.split(/[\\/]/).pop() : attributes.name;
      if (!id) throw new Error(`Missing ${label} testcase file`);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    } else if (name === 'skipped') throw new Error(`${label} were skipped`);
    else if (name === 'failure' || name === 'error') throw new Error(`${label} failed`);
    stack.push(name);
  });
  parser.on('closetag', () => stack.pop());
  parser.write(xml).close();
  if (!total) throw new Error(`${label} report recorded zero testcases`);
  if (!required.length || new Set(required).size !== required.length) {
    throw new Error(`Invalid required ${label} list`);
  }
  for (const id of required) {
    if (!counts.has(id)) throw new Error(`Missing required ${label}: ${id}`);
    if (!byFile && counts.get(id) !== 1) throw new Error(`Duplicate required ${label}: ${id}`);
  }
  if (byFile && counts.size !== required.length) throw new Error(`Unexpected ${label} test file`);
  return { total, passed: required.length };
}
