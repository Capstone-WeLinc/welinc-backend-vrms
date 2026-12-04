import { CSV_BOM, csvCell, csvHeader, csvRows } from './csv';

describe('CSV writer (AC-19)', () => {
  it('starts with a byte order mark and one header row', () => {
    expect(csvHeader([{ id: 'a', label: 'Plate', type: 'plate' }])).toBe(
      `${CSV_BOM}Plate\r\n`,
    );
  });

  it.each(['=SUM(A1)', '+1', '-1', '@x', '\tx', '   =x'])(
    'guards the text cell %j against formulas',
    (value) => {
      expect(csvCell(value, 'text').replace(/^"/, '')[0]).toBe("'");
    },
  );

  it('leaves typed negative numbers raw', () => {
    expect(csvCell(-12.5, 'percent')).toBe('-12.5');
    expect(csvCell(1234567, 'peso')).toBe('1234567');
  });

  it('quotes commas, quotes and line breaks, doubling quotes', () => {
    expect(csvCell('a,b', 'text')).toBe('"a,b"');
    expect(csvCell('say "hi"', 'text')).toBe('"say ""hi"""');
    expect(csvCell('a\nb', 'text')).toBe('"a\nb"');
  });

  it('writes dates in Philippine time and codes as words', () => {
    const rows = csvRows(
      [
        { id: 'at', label: 'At', type: 'datetime' },
        { id: 'day', label: 'Day', type: 'date' },
        { id: 'status', label: 'Status', type: 'status' },
        { id: 'none', label: 'None', type: 'int' },
      ],
      [
        {
          at: '2026-12-05T06:30:00.000Z',
          day: '2026-12-05T17:00:00.000Z',
          status: 'IN_PROGRESS',
          none: null,
        },
      ],
    );
    expect(rows).toBe('2026-12-05 14:30,2026-12-06,In progress,\r\n');
  });
});
