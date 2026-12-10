import { ForbiddenException } from '@nestjs/common';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import { PERMISSION_KEY } from '../../../auth/permissions/permission.decorators';
import { defaultKeys } from '../../../auth/permissions/permissions.fake';
import { AuditLogController } from './audit-log.controller';
import type { AuditLogExportService } from './audit-log-export.service';
import type { AuditLogService } from './audit-log.service';

// covers: spec 0045 AC-15, AC-17

describe('audit log routes', () => {
  const files = { export: jest.fn() };
  const controller = new AuditLogController(
    {} as AuditLogService,
    files as unknown as AuditLogExportService,
  );
  const ability = (without?: 'reports.export') => {
    const keys = defaultKeys(['ADMIN']);
    if (without) keys.delete(without);
    return buildAbility('00000000-0000-4000-8000-000000000002', keys);
  };
  const call = (held: ReturnType<typeof ability>) =>
    controller.export({} as never, { user: {} as never }, held, {} as never);

  it.each(['list', 'choices', 'detail', 'export'] as const)(
    '%s needs audit.view',
    (route) => {
      expect(
        Reflect.getMetadata(
          PERMISSION_KEY,
          AuditLogController.prototype[route],
        ),
      ).toEqual(['audit.view']);
    },
  );

  it('also needs reports.export to export', () => {
    expect(() => call(ability('reports.export'))).toThrow(ForbiddenException);
    expect(files.export).not.toHaveBeenCalled();
    void call(ability());
    expect(files.export).toHaveBeenCalledTimes(1);
  });
});
