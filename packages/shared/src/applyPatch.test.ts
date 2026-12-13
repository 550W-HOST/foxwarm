import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyUpdatePatch,
  buildAddedFileContent,
  parseApplyPatchInput,
} from './applyPatch';

const update = (input: string, lines: string[]) => applyUpdatePatch(input, lines, 'sample.cs');
test('Codex punctuation and space mappings work in both directions without rewriting context or insertions', () => {
  const unicode = 'a‐‑‒–—―−b‘’‚‛c“”„‟d\u00a0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000e';
  const ascii = `a-------b''''c""""d${' '.repeat(13)}e`;
  assert.equal(update(`${unicode}\nold`, [` ${ascii}`, '-old', '+new “verbatim”']), `${unicode}\nnew “verbatim”`);
  assert.equal(update(`${ascii}\nold`, [` ${unicode}`, '-old', '+new']), `${ascii}\nnew`);
  assert.equal(update(unicode, [`-${ascii}`, '+replacement']), 'replacement');
});

test('Unicode anchors disambiguate repeated contexts', () => {
  const input = ['section “first”', 'old', 'section “second”', 'old'].join('\n');
  assert.equal(update(input, ['@@ section "second"', '-old', '+new']),
    ['section “first”', 'old', 'section “second”', 'new'].join('\n'));
});

test('Unicode EOF matching preserves CRLF and final newline semantics', () => {
  const input = 'heading\r\ntail “quoted”\r\n';
  assert.equal(update(input, ['-tail "quoted"', '+tail “new”', ' ', '*** End of File']),
    'heading\r\ntail “new”\r\n');
  assert.equal(update('heading\r\ntail “quoted”', ['-tail "quoted"', '+tail “new”', '*** End of File']),
    'heading\r\ntail “new”');
});

test('bare patch without envelope is accepted when it starts with a file action header', () => {
  const patch = ['*** Add File: created.txt', '+alpha', '+', '+omega'].join('\n');
  const operations = parseApplyPatchInput(patch);
  assert.strictEqual(operations.length, 1);
  assert.strictEqual(operations[0].action, 'add');
  assert.strictEqual(buildAddedFileContent(operations[0].lines), ['alpha', '', 'omega'].join('\n'));
});

test('partial envelope still fails as malformed input', () => {
  assert.throws(
    () => parseApplyPatchInput(['*** Begin Patch', '*** Add File: created.txt', '+alpha'].join('\n')),
    /malformed patch envelope/,
  );
});
