import { FeedbackKind, FixFeedbackReason, OfferOutcome } from '@prisma/client';
import { Applies, bucket, matchesModel } from './knowledge-applies';
import { headline, Use } from './knowledge-headline';
import { needsReview, ReviewFacts } from './knowledge-needs-review';
import { queryUnits } from './knowledge-query';

// Spec 0044: the headline (AC-20), the query (AC-11, AC-12), Applies to (AC-43) and Needs review
// (AC-27).

const use = (extra: Partial<Use> = {}): Use => ({
  entryId: 'e1',
  issueId: 'i',
  ticketId: 't',
  closedAt: new Date('2026-12-01'),
  followed: true,
  returned: false,
  repeated: false,
  ...extra,
});

describe('headline', () => {
  it('shows nothing below the minimum, not counting uses not followed', () => {
    const uses = [use(), use(), use(), use(), use({ followed: false })];
    expect(headline(uses, 5)).toBeNull();
  });

  it('takes returns and repeats off, rounding down, and counts a null tick', () => {
    const uses = [
      use(),
      use(),
      use(),
      use({ followed: null }),
      use({ returned: true }),
      use({ repeated: true }),
      use({ followed: false, returned: true }),
    ];
    expect(headline(uses, 5)).toBe(66);
  });
});

describe('queryUnits', () => {
  const groups = [
    ['brakes', 'preno'],
    ['slack adjuster', 'slack'],
  ];

  it('drops stop words and repeats, and offers every synonym', () => {
    expect(queryUnits('The preno is squealing, preno!', groups)).toEqual([
      [['preno'], ['brakes']],
      [['squealing']],
    ]);
  });

  it('reads a synonym phrase as one word', () => {
    expect(queryUnits('slack adjuster loose', groups)[0]).toEqual([
      ['slack', 'adjuster'],
      ['slack'],
    ]);
  });

  it('keeps at most the asked number', () => {
    expect(queryUnits('one two three four', [], 2)).toHaveLength(2);
  });
});

describe('Applies to', () => {
  const nkr = { id: 'v1', make: 'Isuzu', model: 'Elf NKR' };
  const models = [
    { makeKey: 'isuzu', modelKey: 'elf nkr', label: 'Isuzu Elf NKR' },
  ];
  const pin = (retired: boolean) => ({
    vehicleId: 'v1',
    plate: 'ABC 1234',
    make: 'Isuzu',
    model: 'Elf NKR',
    retired,
  });
  const a = (extra: Partial<Applies>): Applies => ({
    models: [],
    pins: [],
    ...extra,
  });

  it('orders pinned, then model, then neutral, then mismatch', () => {
    expect(bucket(a({ pins: [pin(false)], models }), nkr)).toBe(0);
    expect(bucket(a({ models }), nkr)).toBe(1);
    expect(bucket(a({}), nkr)).toBe(2);
    expect(bucket(a({ models }), { ...nkr, id: 'v2', model: 'Forward' })).toBe(
      3,
    );
  });

  it('never matches a retired pin, and does not read it as neutral', () => {
    expect(bucket(a({ pins: [pin(true)] }), nkr)).toBe(3);
    expect(matchesModel(a({ pins: [pin(true)] }), 'isuzu|elf nkr')).toBe(false);
    expect(matchesModel(a({}), 'isuzu|elf nkr')).toBe(true);
  });
});

describe('needsReview', () => {
  const now = new Date('2026-12-06');
  const rules = {
    minUses: 5,
    warnPercent: 70,
    skipMinOffers: 5,
    skipWarnPercent: 50,
    reasonRepeat: 3,
  };
  const since = new Date('2026-11-01');
  const facts = (extra: Partial<ReviewFacts>): ReviewFacts => ({
    reviewBy: new Date('2027-01-01'),
    windowStart: since,
    uses: [],
    offers: [],
    openFeedback: [],
    hasTruckModels: false,
    pins: [],
    ...extra,
  });
  const offer = (outcome: OfferOutcome, at = '2026-11-10') => ({
    outcome,
    resolvedAt: new Date(at),
  });
  const feedback = (
    reason: FixFeedbackReason,
    kind: FeedbackKind = FeedbackKind.NOT_FOLLOWED,
  ) => ({ kind, reason, createdAt: since });
  const codes = (f: ReviewFacts) =>
    needsReview(f, rules, now).map((r) => r.code);

  it('is quiet for a healthy guide', () => {
    expect(codes(facts({ uses: [use(), use(), use(), use(), use()] }))).toEqual(
      [],
    );
  });

  it('lists every warning in words, unsafe first', () => {
    const bad = facts({
      reviewBy: new Date('2026-12-01T04:00:00Z'),
      uses: Array.from({ length: 5 }, (_, i) => use({ returned: i < 3 })),
      offers: [1, 2, 3, 4, 5].map((i) =>
        offer(i < 4 ? OfferOutcome.SKIPPED : OfferOutcome.PICKED),
      ),
      openFeedback: [
        ...[1, 2, 3].map(() => feedback(FixFeedbackReason.OUT_OF_DATE)),
        feedback(FixFeedbackReason.UNSAFE, FeedbackKind.FLAG),
      ],
      pins: [{ retired: true }],
    });
    expect(needsReview(bad, rules, now).map((r) => r.text)).toEqual([
      'Flagged unsafe',
      'Review date passed (1 Dec)',
      'Fixed first time dropped to 40%',
      'Mechanics often skip this guide',
      "3 said it's out of date",
      'Applies only to retired trucks',
    ]);
  });

  it('counts only offers inside the review window', () => {
    const old = [1, 2, 3, 4, 5].map(() =>
      offer(OfferOutcome.SKIPPED, '2026-10-01'),
    );
    expect(codes(facts({ offers: old }))).toEqual([]);
  });
});
