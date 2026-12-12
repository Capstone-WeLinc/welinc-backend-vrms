// The issue category, component and search word changes in Settings, Change history. Those lists
// are edited in Settings, Lookup lists, and every save already writes a KnowledgeEntryChange row
// (knowledge-changes.ts); this turns such a row into a history row shaped like a lookup change.

/** The history key of each list, one per kind of knowledge row. */
export const KNOWLEDGE_LOOKUP_KEYS = {
  CATEGORY: 'lookup.issue_category',
  COMPONENT: 'lookup.knowledge_component',
  SYNONYMS: 'lookup.search_words',
} as const;

const TITLES: Record<string, string> = {
  [KNOWLEDGE_LOOKUP_KEYS.CATEGORY]: 'Issue categories',
  [KNOWLEDGE_LOOKUP_KEYS.COMPONENT]: 'Components',
  [KNOWLEDGE_LOOKUP_KEYS.SYNONYMS]: 'Search words',
};

/** The field that names the value in each list's rows. */
const NAME_FIELD: Record<string, string> = {
  [KNOWLEDGE_LOOKUP_KEYS.CATEGORY]: 'name',
  [KNOWLEDGE_LOOKUP_KEYS.COMPONENT]: 'component',
  [KNOWLEDGE_LOOKUP_KEYS.SYNONYMS]: 'words',
};

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  component: 'Name',
  words: 'Words',
  description: 'Description',
  fixHours: 'Fix time (hours)',
  sortOrder: 'Order',
  isActive: 'Status',
};

/** The knowledge actions this history shows (categories, components and search words). */
export const KNOWLEDGE_LOOKUP_ACTIONS = [
  'CATEGORY_CREATED',
  'CATEGORY_UPDATED',
  'CATEGORY_STATUS',
  'COMPONENT_CREATED',
  'COMPONENT_UPDATED',
  'COMPONENT_STATUS',
  'SYNONYMS_CREATED',
  'SYNONYMS_UPDATED',
  'SYNONYMS_DELETED',
] as const;

/** A lookup action word: the four of spec 0016 AC-20, plus a plain edit and a removal. */
export type KnowledgeLookupAction =
  'CREATE' | 'RENAME' | 'DEACTIVATE' | 'REACTIVATE' | 'UPDATE' | 'DELETE';

/** One field that changed, its values as people read them. */
export type KnowledgeFieldChange = {
  field: string;
  label: string;
  before: string | null;
  after: string | null;
};

type StoredChange = {
  field: string;
  before: string | null;
  after: string | null;
};

/** A stored value as text: the log keeps strings (or null); anything else reads as no value. */
const text = (value: unknown): string | null =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean'
    ? String(value)
    : null;

function storedChanges(value: unknown): StoredChange[] {
  if (!Array.isArray(value)) return [];
  const items: unknown[] = value;
  return items
    .filter(
      (c): c is Record<string, unknown> =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as Record<string, unknown>).field === 'string',
    )
    .map((c) => ({
      field: c.field as string,
      before: text(c.before),
      after: text(c.after),
    }));
}

const statusWord = (value: string | null) =>
  value === null ? null : value === 'true' ? 'Active' : 'Inactive';

/**
 * The history row for one KnowledgeEntryChange row. `before` and `after` keep the lookup shape
 * (`{ name, isActive }`) so a page that reads only those still shows a create, rename or status
 * change; `changes` lists every field that changed.
 */
export function knowledgeLookupRow(input: {
  key: string;
  action: string;
  changes: unknown;
  /** The category's current name: the category row itself, or the component's system. */
  categoryName: string | null;
}) {
  const nameField = NAME_FIELD[input.key] ?? 'name';
  const stored = storedChanges(input.changes);
  const named = stored.find((c) => c.field === nameField);
  // A component row names its component even when the name did not change (before = after)
  const changed = stored.filter(
    (c) => !(c.field === nameField && c.before === c.after),
  );
  const status = changed.find((c) => c.field === 'isActive');

  const isCategory = input.key === KNOWLEDGE_LOOKUP_KEYS.CATEGORY;
  const name =
    named?.after ?? named?.before ?? (isCategory ? input.categoryName : null);
  const nameBefore = named?.before ?? name;

  let action: KnowledgeLookupAction;
  if (input.action.endsWith('_CREATED')) action = 'CREATE';
  else if (input.action.endsWith('_DELETED')) action = 'DELETE';
  else if (status)
    action = status.after === 'true' ? 'REACTIVATE' : 'DEACTIVATE';
  else if (
    input.key !== KNOWLEDGE_LOOKUP_KEYS.SYNONYMS &&
    changed.length > 0 &&
    changed.every((c) => c.field === nameField)
  ) {
    action = 'RENAME';
  } else action = 'UPDATE';

  const side = (n: string | null, active: string | null | undefined) =>
    active === undefined || active === null
      ? { name: n ?? '' }
      : { name: n ?? '', isActive: active === 'true' };

  const title = TITLES[input.key] ?? input.key;
  let label: string;
  if (input.key === KNOWLEDGE_LOOKUP_KEYS.COMPONENT) {
    const system = input.categoryName ? ` (${input.categoryName})` : '';
    label = name
      ? `${title}: ${name}${system}`
      : `${title}${input.categoryName ? ` in ${input.categoryName}` : ''}`;
  } else {
    label = `${title}: ${name ?? ''}`.trimEnd();
  }

  return {
    label,
    action,
    before: action === 'CREATE' ? null : side(nameBefore, status?.before),
    after: action === 'DELETE' ? null : side(name, status?.after),
    changes: changed.map((c): KnowledgeFieldChange => ({
      field: c.field,
      label: FIELD_LABELS[c.field] ?? c.field,
      before: c.field === 'isActive' ? statusWord(c.before) : c.before,
      after: c.field === 'isActive' ? statusWord(c.after) : c.after,
    })),
  };
}
