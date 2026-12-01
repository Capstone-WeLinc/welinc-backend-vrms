import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/** VRMS spec 0035, API surface: 10 push device registers a minute per signed in person. */
@Injectable()
export class PushDeviceThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, any>): Promise<string> {
    const user = (req as { user?: { sub?: string } }).user;
    return Promise.resolve(user?.sub ?? String(req.ip));
  }

  protected throwThrottlingException(): Promise<void> {
    throw new HttpException(
      {
        statusCode: 429,
        code: 'PUSH_DEVICE_RATE_LIMITED',
        message:
          'Too many phone registrations in a minute. Wait a moment and try again.',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
