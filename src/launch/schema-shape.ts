/**
 * #179 W8n: a role grammar's shape in compact TypeScript-like text, for a model that cannot read the grammar itself.
 *
 * Codex's code mode (every gpt-6 model's catalog entry is `code_mode_only`) offers MCP tools only inside `exec`, and
 * declares each with its own reduction of the input schema: below a fixed depth every subschema becomes `unknown`
 * (a candidate's three forms, a lead, a source). The tool's description reaches the model whole, so the submit tool
 * states the shape there, and a refusal states the shape expected at the path it names.
 */
type Schema = Record<string, unknown>;

const record = (value: unknown): Schema | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Schema) : null;
const branches = (schema: Schema): Schema[] | null => {
  const list = schema.anyOf ?? schema.oneOf;
  return Array.isArray(list)
    ? list.flatMap((item: unknown): Schema[] => {
        const found = record(item);
        return found ? [found] : [];
      })
    : null;
};
const literal = (value: unknown) => JSON.stringify(value);
const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
const union = (parts: readonly string[]) => [...new Set(parts)].join(' | ') || 'never';
/** Whether a schema renders as more than one form, so that as an array's items it needs parentheses. */
const isUnion = (schema: Schema): boolean => {
  const forms = branches(schema);
  if (forms) return new Set(forms.map(render)).size > 1;
  if (Array.isArray(schema.enum)) return schema.enum.length > 1;
  return Array.isArray(schema.type) && schema.type.length > 1;
};

function render(schema: Schema): string {
  const forms = branches(schema);
  if (forms) return union(forms.map(render));
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum)) return union(schema.enum.map(literal));
  const types = Array.isArray(schema.type) ? (schema.type as unknown[]) : schema.type ? [schema.type] : [];
  if (types.length > 1) return union(types.map((type) => render({ ...schema, type })));
  switch (types[0]) {
    case 'object': {
      const properties = record(schema.properties) ?? {};
      const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
      const names = Object.keys(properties);
      if (!names.length) return 'object';
      return `{ ${names.map((name) => `${key(name)}${required.has(name) ? '' : '?'}: ${render(record(properties[name]) ?? {})}`).join('; ')} }`;
    }
    case 'array': {
      const items = record(schema.items);
      const text = items ? render(items) : 'unknown';
      return `${items && isUnion(items) ? `(${text})` : text}[]`;
    }
    case 'string':
      return schema.format === 'date-time' ? 'string (date-time)' : 'string';
    case 'integer':
      return 'integer';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    default:
      return 'unknown';
  }
}

/** Cut to at most `limit` UTF-16 units, at a boundary, saying so. */
const bounded = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  const cut = text.slice(0, Math.max(0, limit - 2));
  const at = Math.max(cut.lastIndexOf('; '), cut.lastIndexOf(' | '));
  return `${at > 0 ? cut.slice(0, at) : cut} …`;
};

/** The whole grammar's shape: `?` marks an optional key, `|` the allowed forms. */
export function schemaShape(schema: unknown, limit = Number.POSITIVE_INFINITY): string {
  const root = record(schema);
  return bounded(root ? render(root) : 'unknown', limit);
}

const expand = (list: readonly Schema[]): Schema[] =>
  list.flatMap((item) => {
    const forms = branches(item);
    return forms ? expand(forms) : [item];
  });
/** The one value a property allows (`const`, or an enum of one), as JSON text; null when it allows more. */
const fixed = (schema: unknown): string | null => {
  const property = record(schema);
  if (!property) return null;
  if ('const' in property) return JSON.stringify(property.const);
  return Array.isArray(property.enum) && property.enum.length === 1 ? JSON.stringify(property.enum[0]) : null;
};
/**
 * The allowed forms that fit a submitted object: those whose fixed properties (a discriminator such as `workType`)
 * agree with it. Every form when the value is no object or none fits, so a wrong discriminator still sees them all.
 */
function fitting(forms: readonly Schema[], value: unknown): Schema[] {
  const submitted = record(value);
  if (!submitted) return [...forms];
  const fit = forms.filter((form) => {
    const properties = record(form.properties);
    if (!properties) return false;
    return Object.entries(properties).every(([name, property]) => {
      const one = fixed(property);
      return one === null || !Object.hasOwn(submitted, name) || JSON.stringify(submitted[name]) === one;
    });
  });
  return fit.length ? fit : [...forms];
}

/**
 * The subschemas a dotted path names (`candidate.documentedStatus.asOf`, `retrieval.sources.0`), following every
 * allowed form that has the next step. `(root)` is the grammar itself. Given the submitted value, a union is narrowed
 * at each step to the forms the value there fits (#179 W8n: a refute_claim candidate is told its own status).
 */
export function schemasAt(schema: unknown, path: string, value?: unknown): Schema[] {
  const root = record(schema);
  if (!root) return [];
  const steps = path === '(root)' || path === '' ? [] : path.split('.');
  let found: Schema[] = [root];
  let node: unknown = value;
  for (const step of steps) {
    const index = /^\d+$/.test(step);
    found = fitting(expand(found), node).flatMap((item) => {
      const next = record(index ? item.items : record(item.properties)?.[step]);
      return next ? [next] : [];
    });
    const parent = node !== null && typeof node === 'object' ? (node as Record<string, unknown>) : null;
    node = parent ? (Array.isArray(parent) ? parent[Number(step)] : parent[step]) : undefined;
    if (!found.length) return [];
  }
  return fitting(expand(found), node);
}

/** The shape expected at a path, bounded; null where the grammar has nothing there. */
export function shapeAt(schema: unknown, path: string, limit = 600, value?: unknown): string | null {
  const found = schemasAt(schema, path, value);
  return found.length ? bounded(union(found.map(render)), limit) : null;
}

/** The keys an object at the path may have; null where no form there is an object with named keys. */
export function keysAt(schema: unknown, path: string, value?: unknown): string[] | null {
  const names = schemasAt(schema, path, value).flatMap((item) => Object.keys(record(item.properties) ?? {}));
  return names.length ? [...new Set(names)] : null;
}

/**
 * The submit tool's description on Codex: the contract's description, then the whole argument shape. Codex keeps a
 * description whole (live probe, Codex 0.177.4: 30 KB) and appends its own declaration after it.
 */
export const codexSubmitDescription = (description: string, grammar: unknown): string =>
  `${description}\n\nThe argument in full (code mode's declaration below shortens its deeper parts to unknown; ? marks an optional key, | separates the allowed forms):\n${schemaShape(grammar)}`;
