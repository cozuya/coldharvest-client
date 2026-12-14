// go-v2.14 (#93): the scout's pinned source, read for display only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fallbackLine, scoutSource } from '../src/launch/target-source.ts';

test('a scout context names the menu it ranks or why it searches; anything else is unexplained', () => {
  assert.deepEqual(
    scoutSource({
      targetSource: { mode: 'inventory', requested: 'inventory', menu: { sha256: 'x', entries: [{}, {}] } },
    }),
    { mode: 'inventory', entries: 2 }
  );
  assert.deepEqual(
    scoutSource({ targetSource: { mode: 'internet', requested: 'inventory', fallback: 'search_only_work_types' } }),
    { mode: 'internet', requested: 'inventory', fallback: 'search_only_work_types' }
  );
  // Earlier scouts pin no source; a shape this client does not know is not read.
  for (const context of [
    {},
    null,
    'text',
    { targetSource: { mode: 'other' } },
    { targetSource: { mode: 'inventory' } },
  ])
    assert.equal(scoutSource(context), null);
});

test('only a search that replaced a requested inventory menu is explained, by its reason', () => {
  const line = (fallback: string | null, requested = 'inventory') =>
    fallbackLine({ mode: 'internet', requested, fallback });
  assert.match(line('menu_empty')!, /no seed inventory problem is left for your selection\.$/);
  assert.match(line('search_only_work_types')!, /your selected work types have no seed inventory\.$/);
  assert.match(line('mixed_work_types')!, /also includes work types without seed inventory \(select open problems/);
  assert.match(line('inventory_unreadable')!, /the seed inventory could not be read\.$/);
  // A reason added by a later service still says that the search replaced the inventory.
  assert.match(line('something_new')!, /^Searching the internet instead of the seed inventory: /);
  assert.equal(line(null, 'internet'), null);
  assert.equal(fallbackLine({ mode: 'inventory', entries: 4 }), null);
});
