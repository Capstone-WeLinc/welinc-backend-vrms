import { HttpStatus, Injectable } from '@nestjs/common';
import { UserThrottlerGuard } from '../attachments/attachments.guard';
import { exportError } from './report-export.service';

/** Spec 0041, AC-24: the per user throttle of uploads, with the export's own refusal. */
@Injectable()
export class ReportThrottlerGuard extends UserThrottlerGuard {
  protected throwThrottlingException(): Promise<void> {
    throw exportError(
      HttpStatus.TOO_MANY_REQUESTS,
      'EXPORT_RATE_LIMITED',
      'Too many exports in a minute. Wait a moment and try again.',
    );
  }
}
