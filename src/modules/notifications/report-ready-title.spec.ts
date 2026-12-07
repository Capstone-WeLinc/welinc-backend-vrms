import { NOTIFICATION_CATALOG } from './notification-catalog';

// covers: spec 0041, subscription email subject "<Report>: <headline> (<period>)"
const title = (data: Record<string, unknown>) =>
  NOTIFICATION_CATALOG['report.ready'].text(data).title;

describe('report.ready title', () => {
  it('joins report, headline and period', () => {
    expect(
      title({
        reportName: 'Completed repairs',
        headline: '86% closed on time',
        periodLabel: 'Nov 2026',
      }),
    ).toBe('Completed repairs: 86% closed on time (Nov 2026)');
    expect(
      title({
        reportName: 'Overdue tickets',
        headline: '4 overdue tickets',
        periodLabel: 'Fri 5 Dec',
      }),
    ).toBe('Overdue tickets: 4 overdue tickets (Fri 5 Dec)');
  });

  it('leaves the brackets out without a period', () => {
    expect(title({ reportName: 'R', headline: 'h' })).toBe('R: h');
  });
});
