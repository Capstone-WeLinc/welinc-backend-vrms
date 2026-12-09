import { Injectable, NotFoundException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { OPEN_STATUSES } from '../ticket-statuses';
import { vehicleOdometerFloor } from '../odometer';
import { isOccupied } from '../mechanic-workload';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { SettingsService } from '../../../settings/settings.service';
import { vehicleRecurringIssues } from '../../integrations/repeat-repairs';

@Injectable()
export class ConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  // ─── Garages ────────────────────────────────────────────────────────────────

  async listGarages() {
    const garages = await this.prisma.garage.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return garages;
  }

  // ─── Vehicles ───────────────────────────────────────────────────────────────

  async listVehicles() {
    // Spec 0029, AC-5: only active trucks linked to VMMS can be picked
    const vehicles = await this.prisma.vehicle.findMany({
      where: { isActive: true, deletedAt: null, vmmsVehicleId: { not: null } },
      select: {
        id: true,
        plateNumber: true,
        model: true,
        status: true,
        // Spec 0046, AC-19: New ticket fills in the truck's home garage
        garage: { select: { id: true, name: true } },
      },
      orderBy: { plateNumber: 'asc' },
    });
    return vehicles;
  }

  // ─── Vehicle summary (spec 0016, AC-11) ─────────────────────────────────────

  /** What the system knows about a truck, for the new ticket form after a pick. */
  async vehicleSummary(id: string) {
    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id, isActive: true, deletedAt: null },
      select: {
        id: true,
        plateNumber: true,
        model: true,
        status: true,
        // Spec 0029 (child 0005), AC-31: VMMS's reading, the form's starting value
        odometer: true,
        vehicleType: { select: { id: true, name: true } },
      },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');

    // Spec 0036, AC-14: the same rule and settings that mark a ticket a recurring issue
    const repeatWindowDays = this.settings.get('repairs.repeatWindowDays');
    const [
      lastOdometer,
      lastClosed,
      lastTicket,
      openTicket,
      retirement,
      recurringIssues,
    ] = await Promise.all([
      vehicleOdometerFloor(this.prisma, id),
      this.prisma.repairTicket.aggregate({
        _max: { closedAt: true },
        where: { vehicleId: id, repairStatus: RepairStatus.CLOSED },
      }),
      this.prisma.repairTicket.findFirst({
        where: {
          vehicleId: id,
          repairStatus: { not: RepairStatus.CANCELLED },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          driver: {
            select: {
              id: true,
              name: true,
              licenseNumber: true,
              isActive: true,
              deletedAt: true,
            },
          },
        },
      }),
      this.prisma.repairTicket.findFirst({
        where: { vehicleId: id, repairStatus: { in: OPEN_STATUSES } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, repairNumber: true, repairStatus: true },
      }),
      // AC-28: a truck waiting on VMMS's retirement decision takes no new ticket
      this.prisma.retirementRequest.findFirst({
        where: { vehicleId: id, status: 'WAITING' },
        select: { id: true },
      }),
      vehicleRecurringIssues(
        this.prisma,
        id,
        {
          count: this.settings.get('repairs.repeatCount'),
          windowDays: repeatWindowDays,
        },
        new Date(),
      ),
    ]);

    const driver = lastTicket?.driver;
    const lastDriver =
      driver && driver.isActive && !driver.deletedAt
        ? {
            id: driver.id,
            name: driver.name,
            licenseNumber: driver.licenseNumber,
          }
        : null;

    return {
      id: vehicle.id,
      plateNumber: vehicle.plateNumber,
      model: vehicle.model,
      status: vehicle.status,
      type: vehicle.vehicleType,
      lastOdometer,
      vmmsOdometer: vehicle.odometer,
      retirementPending: retirement !== null,
      lastRepairAt: lastClosed._max.closedAt,
      lastDriver,
      openTicket,
      recurringIssues,
      repeatWindowDays,
    };
  }

  // ─── Available In-house Mechanics ───────────────────────────────────────────

  async listAvailableMechanics(ability: AppAbility) {
    // The load and the contact details go only to people who give out work or manage the team;
    // a mechanic's own pickers need just who is free or on a job
    const full =
      ability.can('ticket.assign', 'Permission') ||
      ability.can('team.manage', 'Permission');
    // Every Mechanic row is an in house mechanic linked to a welinc-auth user (spec 0010)
    const all = await this.prisma.mechanic.findMany({
      // Suite spec 0018 child 0002, AC-33: only people who hold ticket.assignable are offered
      where: { isActive: true, assignable: true },
      select: {
        id: true,
        name: true,
        // The Users page matches a mechanic to an account by authUserId (spec 0009, AC-9)
        authUserId: true,
        email: true,
        garage: { select: { id: true, name: true } },
        assignments: {
          where: { repairTicket: { repairStatus: { in: OPEN_STATUSES } } },
          select: { repairTicket: { select: { repairStatus: true } } },
        },
      },
      orderBy: { name: 'asc' },
    });

    // Spec 0016, AC-14: openCount and busy let the picker show who is least loaded
    return all.map((mechanic) => ({
      id: mechanic.id,
      name: mechanic.name,
      // Spec 0040, AC-5: for every caller, so any picker can put the ticket's garage first
      garage: mechanic.garage,
      isAvailable: mechanic.assignments.length === 0,
      openCount: full ? mechanic.assignments.length : null,
      // The same Occupied rule as the Users page (feature 57)
      busy: isOccupied(
        mechanic.assignments.map((a) => a.repairTicket.repairStatus),
      ),
      email: full ? mechanic.email : null,
      authUserId: full ? mechanic.authUserId : null,
    }));
  }

  // ─── Drivers (for autocomplete) ─────────────────────────────────────────────

  /**
   * Active drivers matching `q` on name or license, up to 20 by name (spec 0016, AC-13). The
   * license number goes only to a caller who may create tickets; it is personal data.
   */
  async listDrivers(q: string | undefined, ability: AppAbility) {
    const term = q?.trim();
    const rows = await this.prisma.driver.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        ...(term && {
          OR: [
            { name: { contains: term, mode: 'insensitive' } },
            { licenseNumber: { contains: term, mode: 'insensitive' } },
          ],
        }),
      },
      select: { id: true, name: true, licenseNumber: true },
      orderBy: { name: 'asc' },
      take: 20,
    });
    if (ability.can('create', 'RepairTicket')) return rows;
    return rows.map(({ id, name }) => ({ id, name }));
  }
}
