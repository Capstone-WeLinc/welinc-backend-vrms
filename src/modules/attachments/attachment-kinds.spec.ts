import {
  ATTACHMENT_KINDS,
  DOCUMENT_KINDS,
  isPhotoKind,
  KIND_RULES,
  PHOTO_KINDS,
  photoKindFor,
  visibleAttachmentWhere,
  visibleKinds,
} from './attachment-kinds';

// Spec 0017, AC-4, AC-9, AC-15, AC-16: what each kind accepts and which right and cap it follows.

describe('KIND_RULES (AC-4)', () => {
  it('accepts photos only for a vehicle photo', () => {
    expect(KIND_RULES.VEHICLE_PHOTO.accepts).toEqual([
      'image/jpeg',
      'image/png',
      'image/heic',
    ]);
  });

  it('accepts only PDF for an other document', () => {
    expect(KIND_RULES.OTHER_DOCUMENT.accepts).toEqual(['application/pdf']);
  });

  it('accepts photos and PDF for a receipt', () => {
    expect(KIND_RULES.RECEIPT.accepts).toContain('application/pdf');
    expect(KIND_RULES.RECEIPT.accepts).toContain('image/jpeg');
  });

  it('takes images only for both photo groups and labels them Before and After (spec 0018, AC-2, AC-18)', () => {
    for (const kind of ['VEHICLE_PHOTO', 'PROOF'] as const) {
      expect(KIND_RULES[kind].accepts).toEqual([
        'image/jpeg',
        'image/png',
        'image/heic',
      ]);
    }
    expect(KIND_RULES.VEHICLE_PHOTO.label).toBe('Before photo');
    expect(KIND_RULES.PROOF.label).toBe('After photo');
  });

  it('files a photo as Before until work starts, After once it has (spec 0018, AC-1)', () => {
    expect(photoKindFor(false)).toBe('VEHICLE_PHOTO');
    expect(photoKindFor(true)).toBe('PROOF');
    expect(PHOTO_KINDS.every(isPhotoKind)).toBe(true);
    expect(isPhotoKind('RECEIPT')).toBe(false);
  });

  it('has a rule, a label and a human readable accepts text for every kind', () => {
    expect(ATTACHMENT_KINDS.sort()).toEqual(
      [
        'JOB_ORDER',
        'OTHER_DOCUMENT',
        'PROOF',
        'RECEIPT',
        'VEHICLE_PHOTO',
      ].sort(),
    );
    for (const kind of ATTACHMENT_KINDS) {
      expect(KIND_RULES[kind].label).not.toBe('');
      expect(KIND_RULES[kind].acceptsLabel).not.toBe('');
    }
  });
});

describe('add rights and visibility (AC-15, AC-16)', () => {
  it('ties photos and proof to the files right, documents to the documents right', () => {
    expect(KIND_RULES.VEHICLE_PHOTO.addAction).toBe('addFiles');
    expect(KIND_RULES.PROOF.addAction).toBe('addFiles');
    expect(KIND_RULES.RECEIPT.addAction).toBe('addDocuments');
    expect(KIND_RULES.OTHER_DOCUMENT.addAction).toBe('addDocuments');
  });

  it('marks exactly the cost paperwork as costs only', () => {
    const costsOnly = ATTACHMENT_KINDS.filter((k) => KIND_RULES[k].costsOnly);
    expect(costsOnly.sort()).toEqual([
      'JOB_ORDER',
      'OTHER_DOCUMENT',
      'RECEIPT',
    ]);
  });

  it('counts receipts and other documents against the document cap (AC-9)', () => {
    expect([...DOCUMENT_KINDS].sort()).toEqual(['OTHER_DOCUMENT', 'RECEIPT']);
  });
});

describe('visibleAttachmentWhere (spec 0038, AC-3 and 0002 AC-28)', () => {
  const none = {
    canViewCosts: false,
    outsource: false,
    outsourceCosts: false,
    outsourceApprove: false,
  };

  it('keeps the plain kind filter for ticket.costs.view holders', () => {
    expect(
      visibleAttachmentWhere({ ...none, canViewCosts: true, outsource: true }),
    ).toEqual({ kind: { in: visibleKinds(true) } });
  });

  it('shows no cost paperwork to someone with no shop key', () => {
    expect(visibleAttachmentWhere(none)).toEqual({
      kind: { in: visibleKinds(false) },
    });
  });

  it('adds job linked receipts and job orders for the shop money key', () => {
    const where = visibleAttachmentWhere({ ...none, outsourceCosts: true });
    expect(where.OR).toContainEqual({
      kind: { in: ['RECEIPT', 'JOB_ORDER'] },
      outsourcedJobId: { not: null },
    });
  });

  it('adds the paperwork of jobs awaiting approval for approvers', () => {
    const where = visibleAttachmentWhere({ ...none, outsourceApprove: true });
    expect(where.OR).toContainEqual({
      kind: { in: ['RECEIPT', 'JOB_ORDER'] },
      outsourcedJob: { state: 'AWAITING_APPROVAL' },
    });
  });

  it('adds only job orders with no authorized amount for ticket.outsource alone', () => {
    const where = visibleAttachmentWhere({ ...none, outsource: true });
    expect(where.OR).toHaveLength(2);
    expect(where.OR).toContainEqual({
      kind: 'JOB_ORDER',
      outsourcedJob: { authorizedAmount: null },
    });
  });
});
