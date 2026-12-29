'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

async function editor(ai, generated, selected) {
  const html = await ejs.renderFile(path.join(__dirname, 'view-story-new.ejs'), {
    family: { id: 7 }, membership: { role: 'admin' }, ai, generated, selected,
    memories: ['A', 'B', 'C'].map((title, i) => ({ id: i + 1, title })),
    title: '', content: generated || '', fmtMemDate: () => '', t: key => key,
  });
  const form = html.match(/<form [^>]*action="\/families\/7\/stories"[^>]*>([\s\S]*?)<\/form>/);
  assert.ok(form, 'A save form is required');
  assert.match(form[1], /<textarea name="content"/);
  const inputs = form[1].match(/<input [^>]*name="memory_ids"[^>]*>/g) || [];
  assert.equal(inputs.length, 3);
  for (const input of inputs) assert.match(input, /type="checkbox"/);
  assert.deepEqual(inputs.filter(input => /\bchecked\b/.test(input))
    .map(input => Number(input.match(/value="(\d+)"/)[1])), selected);
  return form[1];
}

test('L03: the save form owns every source checkbox, including without AI', async () => {
  const manual = await editor(false, null, []);
  assert.doesNotMatch(manual, /\/generate/);
  const enabled = await editor(true, null, []);
  assert.match(enabled, /formaction="\/families\/7\/stories\/generate" formnovalidate/);
  assert.doesNotMatch(enabled.match(/<button [^>]*type="submit"[^>]*>/)[0], /formaction/);
});

test('L03: generated sources remain editable without stale hidden IDs', async () => {
  await editor(true, 'Draft', [1, 3]);
});
