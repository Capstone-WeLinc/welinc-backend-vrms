import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma.service';
import { RELEASABLE_STATUSES } from '../../vrms/ticket-statuses';
import type { OpenWorkResponse } from './open-work.dto';

/**
 * Suite spec 0021, AC-8 and AC-13: the repair jobs a person holds, so the portal can show them
 * before an account is closed. The same statuses a release takes them off, so the list and the
 * release always agree. Read only.
 */
@Injectable()
export class OpenWorkService {
  constructor(private readonly prisma: PrismaService) {}

  async forPerson(authUserId: string): Promise<OpenWorkResponse> {
    const tickets = await this.prisma.repairTicket.findMany({
      where: {
        repairStatus: { in: RELEASABLE_STATUSES },
        assignments: { some: { mechanic: { authUserId } } },
      },
      // Oldest first; the id keeps two tickets opened in the same instant in a fixed order
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        repairNumber: true,
        repairStatus: true,
        vehicle: { select: { plateNumber: true } },
      },
    });
    return {
      total: tickets.length,
      jobs: tickets.map((t) => ({
        id: t.id,
        number: t.repairNumber,
        plate: t.vehicle.plateNumber,
        status: t.repairStatus,
      })),
    };
  }
}
