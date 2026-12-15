// Server #51 (#50 B07): what `setup` offers is what the service's registries say is active.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  accessChoices,
  ALL_FIELDS,
  fieldChoices,
  readRegistries,
  workTypeChoices,
  type Registries,
  scoutingOverride,
  selectionLimit,
  selectionRefusal,
} from '../src/launch/registries.ts';
import { LaunchServiceError, type LaunchService } from '../src/launch/service.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const field = (n: number, key: string, label: string, parents: number[] = [], status = 'active') => ({
  id: id(n),
  key,
  label,
  aliases: [],
  parentIds: parents.map(id),
  status: status as 'active' | 'retired',
});
const registries: Registries = {
  workTypes: [
    { key: 'open_problem', label: 'Open problem', status: 'active', definition: 'd' },
    { key: 'survey', label: 'Survey', status: 'defined', definition: 'd' },
    { key: 'old', label: 'Old', status: 'retired', definition: 'd' },
  ],
  fields: [
    field(1, 'mathematics', 'Mathematics'),
    field(2, 'combinatorics', 'Combinatorics', [1]),
    field(3, 'graph-theory', 'Graph theory', [2]),
    field(4, 'physics', 'Physics'),
    field(5, 'alchemy', 'Alchemy', [], 'retired'),
    // A subfield whose only parent is retired stands on its own.
    field(6, 'transmutation', 'Transmutation', [5]),
    // Two parents: listed once, under the first that is active.
    field(7, 'mathematical-physics', 'Mathematical physics', [5, 4, 1]),
  ],
  providers: [
    { key: 'openai', label: 'OpenAI', status: 'active', accessModes: ['subscription', 'api_key'] },
    { key: 'anthropic', label: 'Anthropic', status: 'active', accessModes: ['api_key', 'credits'] },
    { key: 'google', label: 'Google', status: 'retired', accessModes: [] },
    // Active in the registry, with no adapter in this client: not offered.
    { key: 'other-lab', label: 'Other lab', status: 'active', accessModes: ['subscription'] },
  ],
};

test('only active work types can be selected', () => {
  assert.deepEqual(workTypeChoices(registries), [{ value: 'open_problem', label: 'Open problem' }]);
});

test('Open problem is offered first, then the other active work types by label', () => {
  const active = (key: string, label: string) => ({ key, label, status: 'active' }) as never;
  const three = {
    ...registries,
    workTypes: [
      active('refute_claim', 'Refute a claim'),
      active('break_record', 'Break a standing record'),
      active('open_problem', 'Open problem'),
    ],
  };
  assert.deepEqual(
    workTypeChoices(three).map((choice) => choice.value),
    ['open_problem', 'break_record', 'refute_claim']
  );
});

test('fields are offered with every field first and each subfield under its parent', () => {
  assert.deepEqual(fieldChoices(registries), [
    { value: ALL_FIELDS, label: 'All fields, including new ones' },
    { value: 'mathematics', label: 'Mathematics' },
    { value: 'combinatorics', label: 'Mathematics › Combinatorics' },
    { value: 'graph-theory', label: 'Mathematics › Combinatorics › Graph theory' },
    { value: 'physics', label: 'Physics' },
    { value: 'mathematical-physics', label: 'Physics › Mathematical physics' },
    { value: 'transmutation', label: 'Transmutation' },
  ]);
  // No active field: nothing to choose from, not even "all".
  assert.deepEqual(fieldChoices({ ...registries, fields: [field(5, 'alchemy', 'Alchemy', [], 'retired')] }), []);
  // Parents that name each other (the service refuses this) still leave every field selectable, once.
  const looped = fieldChoices({ ...registries, fields: [field(1, 'a', 'A', [2]), field(2, 'b', 'B', [1])] });
  assert.deepEqual(looped.map((choice) => choice.value).sort(), [ALL_FIELDS, 'a', 'b'].sort());
});

test('provider access is offered per active provider and mode this client can run', () => {
  assert.deepEqual(
    accessChoices(registries).map(({ value, label }) => [value, label]),
    [
      ['anthropic:api_key', 'Anthropic API key · billed per use'],
      ['openai:subscription', 'Codex · OpenAI subscription'],
      ['openai:api_key', 'OpenAI API key · billed per use'],
    ]
  );
});

test('the registries are read page by page, each record held to its reference and its key', async () => {
  const stored = new Map<string, Buffer>();
  const entry = (record: { key: string }, key = record.key) => {
    const bytes = Buffer.from(JSON.stringify(record));
    const ref = {
      id: id(1000 + stored.size),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.byteLength,
    };
    stored.set(ref.id, bytes);
    return { key, record: ref };
  };
  const service = (pages: Record<string, object>, tamper = false) =>
    ({
      call: async (
        operation: string,
        _params: unknown,
        _body: unknown,
        _receipt: string,
        _signal: AbortSignal,
        query: { cursor?: string }
      ) => {
        assert.equal(operation, 'registries');
        return pages[query.cursor ?? 'first'];
      },
      getContent: async (request: { params: { artifactId: string }; query: { offset: string; bytes: string } }) => {
        const bytes = stored.get(request.params.artifactId)!;
        const part = bytes.subarray(
          Number(request.query.offset),
          Number(request.query.offset) + Number(request.query.bytes)
        );
        return tamper ? Buffer.from(part.toString('utf8').replace('Open', 'Shut')) : part;
      },
    }) as unknown as LaunchService;
  const signal = new AbortController().signal;
  const pages = {
    first: {
      protocol: 'go-v2',
      workTypes: [entry(registries.workTypes[0]!)],
      fields: [entry(registries.fields[0]!)],
      providers: [],
      nextCursor: 'second',
    },
    second: {
      protocol: 'go-v2',
      workTypes: [],
      fields: [entry(registries.fields[1]!)],
      providers: [entry(registries.providers[0]!)],
      nextCursor: null,
    },
  };
  const read = await readRegistries(service(pages), 'receipt', signal);
  assert.deepEqual(
    [read.workTypes.map((t) => t.key), read.fields.map((f) => f.key), read.providers.map((p) => p.key)],
    [['open_problem'], ['mathematics', 'combinatorics'], ['openai']]
  );
  const refused = (work: Promise<unknown>, code: string) =>
    assert.rejects(work, (error) => error instanceof LaunchServiceError && error.code === code);
  // Bytes that are not the reference's, a record under another entry's key, and no session.
  await refused(readRegistries(service(pages, true), 'receipt', signal), 'INVALID_RESPONSE');
  await refused(
    readRegistries(
      service({ first: { ...pages.second, fields: [entry(registries.fields[1]!, 'mathematics')] } }),
      'receipt',
      signal
    ),
    'INVALID_RESPONSE'
  );
  await refused(readRegistries(service(pages), null, signal), 'AUTH_REQUIRED');
});

test('an answer the contract could not store is refused where it is given', () => {
  const offered = [
    { value: ALL_FIELDS, label: 'All fields, including new ones' },
    ...Array.from({ length: selectionLimit + 1 }, (_, i) => ({ value: `field-${i}`, label: `Field ${i}` })),
  ];
  const named = offered.slice(1).map((choice) => choice.value);
  assert.equal(selectionLimit, 100);
  assert.equal(selectionRefusal('field', named.slice(0, selectionLimit), offered), null);
  assert.equal(selectionRefusal('field', named, offered), 'Select at most 100 fields, or all fields.');
  // Every field is one stored value: it is never too many, with or without named fields beside it.
  assert.equal(selectionRefusal('field', [ALL_FIELDS, ...named], offered), null);
  assert.equal(selectionRefusal('work type', named, offered.slice(1)), 'Select at most 100 work types.');
  assert.equal(selectionRefusal('field', [], offered), 'Select at least one field.');
  assert.equal(selectionRefusal('work type', ['gone'], offered), 'Select at least one work type.');
});

test('a one-off selection names available entries, and takes its other half from the settings', () => {
  const named = { selection: 'named' as const, keys: ['physics', 'alchemy'] };
  // Only fields named: the work types are the stored ones that are still available.
  assert.deepEqual(
    scoutingOverride(
      registries,
      { workTypes: ['open_problem', 'old'], fields: named },
      { workTypes: [], fields: ['graph-theory', 'graph-theory'] }
    ),
    {
      ok: true,
      scouting: { workTypes: ['open_problem'], fields: ['graph-theory'] },
      dropped: [{ kind: 'work type', key: 'old' }],
    }
  );
  // Only work types named: stored named fields without the retired one; every field is every active field.
  assert.deepEqual(
    scoutingOverride(registries, { workTypes: [], fields: named }, { workTypes: ['open_problem'], fields: [] }),
    {
      ok: true,
      scouting: { workTypes: ['open_problem'], fields: ['physics'] },
      dropped: [{ kind: 'field', key: 'alchemy' }],
    }
  );
  const every = scoutingOverride(
    registries,
    { workTypes: ['open_problem'], fields: { selection: 'all_active' } },
    { workTypes: ['open_problem'], fields: [] }
  );
  assert.deepEqual(every.ok && [...every.scouting.fields].sort(), [
    'combinatorics',
    'graph-theory',
    'mathematical-physics',
    'mathematics',
    'physics',
    'transmutation',
  ]);
  // What is named must be available: a retired, a merely defined, an unknown key and the every-field mark
  // are refused by name, and nothing is taken from them.
  for (const [workTypes, fields, pattern] of [
    [['survey'], [], /^Not an available work type: survey\./],
    [['old', 'open_problem'], [], /^Not an available work type: old\./],
    [[], ['alchemy', 'nowhere'], /^Not an available field: alchemy, nowhere\./],
    [[], ['*'], /^Not an available field: \*\./],
  ] as const) {
    const refused = scoutingOverride(
      registries,
      { workTypes: ['open_problem'], fields: { selection: 'all_active' } },
      { workTypes: [...workTypes], fields: [...fields] }
    );
    assert.deepEqual([refused.ok, !refused.ok && refused.exit], [false, 'usage']);
    assert.match(!refused.ok ? refused.message : '', pattern);
  }
  // A stored half with nothing left is never replaced by something broader.
  const gone = scoutingOverride(
    registries,
    { workTypes: ['old'], fields: { selection: 'all_active' } },
    { workTypes: [], fields: ['physics'] }
  );
  assert.deepEqual([gone.ok, !gone.ok && gone.exit], [false, 'setup']);
  assert.match(!gone.ok ? gone.message : '', /No work type of your settings is available any more/);
  // Every field of a registry past the one-off limit cannot be sent: the fields are to be named.
  const wide = {
    ...registries,
    fields: Array.from({ length: selectionLimit + 1 }, (_, i) => field(100 + i, `wide-${i}`, `Wide ${i}`)),
  };
  const tooMany = scoutingOverride(
    wide,
    { workTypes: ['open_problem'], fields: { selection: 'all_active' } },
    { workTypes: ['open_problem'], fields: [] }
  );
  assert.deepEqual([tooMany.ok, !tooMany.ok && tooMany.exit], [false, 'usage']);
  assert.match(!tooMany.ok ? tooMany.message : '', /select 101 fields.*at most 100.*--field/);
  assert.equal(
    scoutingOverride(
      wide,
      { workTypes: ['open_problem'], fields: { selection: 'all_active' } },
      { workTypes: [], fields: ['wide-3'] }
    ).ok,
    true
  );
});

test('#189: a subfield names its field, which the service narrows; other fields count whole', () => {
  const stored = { workTypes: ['open_problem'], fields: { selection: 'named' as const, keys: ['physics'] } };
  // Combinatorics, or any of Physics: the subfield's field is added, and the settings' fields are not used.
  assert.deepEqual(
    scoutingOverride(registries, stored, {
      workTypes: [],
      fields: ['physics'],
      subfields: ['mathematics.combinatorics', 'mathematics.combinatorics'],
    }),
    {
      ok: true,
      scouting: {
        workTypes: ['open_problem'],
        fields: ['physics', 'mathematics'],
        subfields: ['mathematics.combinatorics'],
      },
      dropped: [],
    }
  );
  // Only a subfield: its field alone, not the stored ones.
  assert.deepEqual(
    scoutingOverride(registries, stored, { workTypes: [], fields: [], subfields: ['mathematics.combinatorics'] }),
    {
      ok: true,
      scouting: { workTypes: ['open_problem'], fields: ['mathematics'], subfields: ['mathematics.combinatorics'] },
      dropped: [],
    }
  );
  // No subfield: exactly as before, with no subfields key.
  assert.deepEqual(scoutingOverride(registries, stored, { workTypes: [], fields: ['physics'], subfields: [] }), {
    ok: true,
    scouting: { workTypes: ['open_problem'], fields: ['physics'] },
    dropped: [],
  });
  // A subfield of a field that is not available starts nothing.
  assert.deepEqual(
    scoutingOverride(registries, stored, {
      workTypes: [],
      fields: [],
      subfields: ['alchemy.stones', 'physics.optics'],
    }),
    {
      ok: false,
      exit: 'usage',
      message: 'Not an available field for --subfield: alchemy.stones. Nothing was started.',
    }
  );
});

test('#189: the fields named and the fields their subfields name are one list, within the contract cap', () => {
  const many = {
    ...registries,
    fields: Array.from({ length: selectionLimit + 1 }, (_, i) => ({
      ...registries.fields[0]!,
      id: `f-${i}`,
      key: `field-${i}`,
      label: `Field ${i}`,
      parentIds: [],
    })),
  };
  const stored = { workTypes: ['open_problem'], fields: { selection: 'all_active' as const } };
  const named = Array.from({ length: selectionLimit }, (_, i) => `field-${i}`);
  assert.equal(scoutingOverride(many as never, stored, { workTypes: [], fields: named, subfields: [] }).ok, true);
  assert.deepEqual(
    scoutingOverride(many as never, stored, {
      workTypes: [],
      fields: named,
      subfields: [`field-${selectionLimit}.optics`],
    }),
    {
      ok: false,
      exit: 'usage',
      message: `This selection names ${selectionLimit + 1} fields with its subfields, and a one-off selection names at most ${selectionLimit}. Nothing was started.`,
    }
  );
});
