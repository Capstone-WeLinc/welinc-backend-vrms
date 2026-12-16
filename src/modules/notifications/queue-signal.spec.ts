import { readFileSync } from 'fs';
import { join } from 'path';

// covers: spec 0037 AC-3. Every writer of a queue row publishes the queue signal. A new writer
// can't skip it unnoticed: add its file here, or the grep below finds a write this list misses.

const ROOT = join(__dirname, '..');
const WRITERS: Record<string, string> = {
  'integrations/referrals/referral-intake.service.ts': 'referrals',
  'integrations/referrals/referral-photo-store.ts': 'referrals',
  'vrms/referral-decisions.service.ts': 'referrals',
  'integrations/bms/expedite-intake.service.ts': 'expedite',
  'integrations/bms/expedite-answers.ts': 'expedite',
  'vrms/expedite-decisions.service.ts': 'expedite',
  'integrations/deliveries/enqueue-delivery.ts': 'deliveries',
  'integrations/deliveries/deliveries.service.ts': 'deliveries',
  'integrations/deliveries/delivery-store.ts': 'deliveries',
};

describe('queue signal writers', () => {
  it.each(Object.entries(WRITERS))(
    '%s publishes the %s queue',
    (file, queue) => {
      const text = readFileSync(join(ROOT, file), 'utf8');
      expect(text).toContain(`queueMessage('${queue}')`);
    },
  );
});
