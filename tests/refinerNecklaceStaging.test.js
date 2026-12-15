const test = require('node:test');
const assert = require('node:assert/strict');
const { readNecklace, parseReading, buildNecklaceRules } = require('../src/utils/refinerNecklaceStaging');

test('uçsuz zincirde örnek karedeki pembe uç açıkça silinir, uç istenmez', () => {
  for (const style of [1, 2, 3]) {
    const r = buildNecklaceRules(style, { hasPendant: false, description: 'A tricolor paperclip chain.' });
    assert.equal(r.chainOnly, true);
    assert.match(r.countRule, /HAS NO PENDANT/);
    assert.match(r.countRule, /tricolor paperclip chain/);
    assert.doesNotMatch(r.lock + r.identity + r.strandRule, /pendant|bail/i);
  }
});

test('uçlu kolyede yön kilidi korunur ama örneğin ucu yasaktır', () => {
  const r = buildNecklaceRules(2, { hasPendant: true, description: '' });
  assert.match(r.lock, /pendant is rotated EXACTLY 45/);
  assert.match(r.countRule, /pink stone pendant must never appear/);
});

test('okunamayan üründe koşullu kural kullanılır', () => {
  assert.match(buildNecklaceRules(1, null).countRule, /If it has none, the output has NO pendant/);
});

test('okuma hatası üretimi durdurmaz', async () => {
  assert.equal(await readNecklace('u', async () => { throw new Error('x'); }), null);
  assert.equal(await readNecklace('u', async () => 'bozuk'), null);
  assert.equal(await readNecklace(null), null);
  assert.deepEqual(parseReading('```json\n{"hasPendant":false,"description":"a  chain"}\n```'), { hasPendant: false, description: 'a chain' });
});
