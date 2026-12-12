import { knowledgeLookupRow } from './knowledge-lookup-changes';
import { withComponentName } from '../modules/knowledge/knowledge-lookups.service';

// Settings, Change history: issue category, component and search word rows from the knowledge log

const CAT = 'lookup.issue_category';
const COMP = 'lookup.knowledge_component';
const WORDS = 'lookup.search_words';

describe('knowledgeLookupRow', () => {
  it('reads a new issue category as an add, with its fix time', () => {
    expect(
      knowledgeLookupRow({
        key: CAT,
        action: 'CATEGORY_CREATED',
        changes: [
          { field: 'name', before: null, after: 'Hydraulics' },
          { field: 'fixHours', before: null, after: '6' },
        ],
        categoryName: 'Hydraulics',
      }),
    ).toEqual({
      label: 'Issue categories: Hydraulics',
      action: 'CREATE',
      before: null,
      after: { name: 'Hydraulics' },
      changes: [
        { field: 'name', label: 'Name', before: null, after: 'Hydraulics' },
        {
          field: 'fixHours',
          label: 'Fix time (hours)',
          before: null,
          after: '6',
        },
      ],
    });
  });

  it('reads a name only change as a rename, old and new name on each side', () => {
    const row = knowledgeLookupRow({
      key: CAT,
      action: 'CATEGORY_UPDATED',
      changes: [{ field: 'name', before: 'Brake', after: 'Brakes' }],
      categoryName: 'Brakes',
    });
    expect(row).toMatchObject({
      label: 'Issue categories: Brakes',
      action: 'RENAME',
      before: { name: 'Brake' },
      after: { name: 'Brakes' },
    });
  });

  it('names a category from its current name when the name did not change', () => {
    const row = knowledgeLookupRow({
      key: CAT,
      action: 'CATEGORY_UPDATED',
      changes: [
        { field: 'fixHours', before: '4', after: '8' },
        { field: 'description', before: null, after: 'Pads and drums' },
      ],
      categoryName: 'Brakes',
    });
    expect(row.label).toBe('Issue categories: Brakes');
    expect(row.action).toBe('UPDATE');
    expect(row.changes.map((c) => c.label)).toEqual([
      'Fix time (hours)',
      'Description',
    ]);
  });

  it.each([
    ['false', 'DEACTIVATE', true, false, 'Active', 'Inactive'],
    ['true', 'REACTIVATE', false, true, 'Inactive', 'Active'],
  ])(
    'reads a status change to %s as %s',
    (after, action, wasActive, isActive, beforeWord, afterWord) => {
      const row = knowledgeLookupRow({
        key: CAT,
        action: 'CATEGORY_STATUS',
        changes: [
          {
            field: 'isActive',
            before: after === 'true' ? 'false' : 'true',
            after,
          },
        ],
        categoryName: 'Brakes',
      });
      expect(row).toMatchObject({
        action,
        before: { name: 'Brakes', isActive: wasActive },
        after: { name: 'Brakes', isActive: isActive },
        changes: [{ label: 'Status', before: beforeWord, after: afterWord }],
      });
    },
  );

  it('names a component and its system, and leaves out the unchanged name', () => {
    const row = knowledgeLookupRow({
      key: COMP,
      action: 'COMPONENT_STATUS',
      changes: [
        { field: 'component', before: 'Air dryer', after: 'Air dryer' },
        { field: 'isActive', before: 'true', after: 'false' },
      ],
      categoryName: 'Brakes',
    });
    expect(row).toMatchObject({
      label: 'Components: Air dryer in Brakes',
      action: 'DEACTIVATE',
    });
    expect(row.changes).toHaveLength(1);
  });

  it('names only the system for an older component row with no name', () => {
    const row = knowledgeLookupRow({
      key: COMP,
      action: 'COMPONENT_UPDATED',
      changes: [{ field: 'sortOrder', before: '1', after: '2' }],
      categoryName: 'Brakes',
    });
    expect(row).toMatchObject({
      label: 'Components in Brakes',
      action: 'UPDATE',
      changes: [{ label: 'Order', before: '1', after: '2' }],
    });
  });

  it('reads search word groups: added, edited and removed', () => {
    const add = knowledgeLookupRow({
      key: WORDS,
      action: 'SYNONYMS_CREATED',
      changes: [{ field: 'words', before: null, after: 'brake, brakes' }],
      categoryName: null,
    });
    expect(add).toMatchObject({
      label: 'Search words: brake, brakes',
      action: 'CREATE',
    });
    const edit = knowledgeLookupRow({
      key: WORDS,
      action: 'SYNONYMS_UPDATED',
      changes: [
        {
          field: 'words',
          before: 'brake, brakes',
          after: 'brake, brakes, pad',
        },
      ],
      categoryName: null,
    });
    expect(edit).toMatchObject({
      label: 'Search words: brake, brakes, pad',
      action: 'UPDATE',
      changes: [
        {
          label: 'Words',
          before: 'brake, brakes',
          after: 'brake, brakes, pad',
        },
      ],
    });
    const gone = knowledgeLookupRow({
      key: WORDS,
      action: 'SYNONYMS_DELETED',
      changes: [{ field: 'words', before: 'brake, brakes', after: null }],
      categoryName: null,
    });
    expect(gone).toMatchObject({
      label: 'Search words: brake, brakes',
      action: 'DELETE',
      after: null,
    });
  });

  it('never throws on a row that is not a list', () => {
    expect(
      knowledgeLookupRow({
        key: CAT,
        action: 'CATEGORY_UPDATED',
        changes: null,
        categoryName: null,
      }),
    ).toMatchObject({ label: 'Issue categories:'.trimEnd(), changes: [] });
  });
});

describe('withComponentName', () => {
  it('adds the unchanged name before the changes', () => {
    expect(
      withComponentName(
        [{ field: 'isActive', before: 'true', after: 'false' }],
        'Air dryer',
      ),
    ).toEqual([
      { field: 'component', before: 'Air dryer', after: 'Air dryer' },
      { field: 'isActive', before: 'true', after: 'false' },
    ]);
  });

  it('leaves a rename and an empty save alone', () => {
    const rename = [
      { field: 'component', before: 'Dryer', after: 'Air dryer' },
    ];
    expect(withComponentName(rename, 'Dryer')).toBe(rename);
    expect(withComponentName([], 'Dryer')).toEqual([]);
  });
});
