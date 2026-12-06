import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FlagDto } from './flag.dto';

// covers: spec 0042 AC-27 (AI reason subset and the note rule)

const errors = (body: object) => validate(plainToInstance(FlagDto, body));

describe('FlagDto', () => {
  it('accepts a reason alone, or with a 5 to 300 character note', async () => {
    expect(await errors({ reason: 'TOO_VAGUE' })).toHaveLength(0);
    expect(
      await errors({ reason: 'WRONG_PARTS', note: ' wrong filter ' }),
    ).toHaveLength(0);
  });

  it('needs a note for Other, and refuses a short or long one', async () => {
    expect(await errors({ reason: 'OTHER' })).not.toHaveLength(0);
    expect(await errors({ reason: 'TOO_VAGUE', note: 'abc' })).not.toHaveLength(
      0,
    );
    expect(
      await errors({ reason: 'TOO_VAGUE', note: 'a'.repeat(301) }),
    ).not.toHaveLength(0);
  });

  it('refuses a reason outside the AI subset', async () => {
    expect(await errors({ reason: 'STEP_MISSING' })).not.toHaveLength(0);
  });
});
