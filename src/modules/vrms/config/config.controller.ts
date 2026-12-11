import { MechanicOptionView, VehicleSummaryView } from './config.response';
import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Body,
} from '@nestjs/common';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import {
  garagesOf,
  type AppAbility,
} from '../../../auth/permissions/ability.factory';
import { ConfigService } from './config.service';
import type { AuthUser } from '../../../auth/account-check';
import { MechanicRoster } from '../mechanic-roster.service';
import {
  MechanicWorkService,
  type GarageViewer,
} from '../mechanic-work.service';
import {
  assertEveryGarage,
  pickedGarages,
  readableTickets,
} from '../ticket-access';
import { DirectorySync } from '../directory/directory-sync.service';
import { PeopleCopy } from '../directory/people-copy';
import { SetMechanicGarageDto } from '../dto/set-mechanic-garage.dto';
import { SetPersonGaragesDto } from '../dto/set-person-garages.dto';
import { PickedGarageQueryDto } from '../dto/picked-garage-query.dto';
import { ReleaseTicketsDto } from '../dto/release-tickets.dto';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';

@ApiTags('Fleet and Team')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms')
export class ConfigController {
  constructor(
    private readonly configService: ConfigService,
    private readonly mechanicRoster: MechanicRoster,
    private readonly mechanicWork: MechanicWorkService,
    private readonly directorySync: DirectorySync,
    private readonly peopleCopy: PeopleCopy,
    private readonly outsideShops: OutsideShopsService,
  ) {}

  // GET /vrms/config/outside-shops (spec 0029, AC-36): VMMS's active outside shops for the
  // picker, or the last list (stale) when VMMS can't be reached
  @ApiErrors(503, ['VMMS_UNAVAILABLE'])
  @RequirePermission('config.read')
  @Get('config/outside-shops')
  listOutsideShops() {
    return this.outsideShops.list();
  }

  // GET /vrms/config/garages
  @RequirePermission('config.read')
  @Get('config/garages')
  listGarages() {
    return this.configService.listGarages();
  }

  // GET /vrms/config/vehicles
  @RequirePermission('config.read')
  @Get('config/vehicles')
  listVehicles() {
    return this.configService.listVehicles();
  }

  // GET /vrms/vehicles/:id/summary (spec 0016 AC-11, spec 0048 AC-3, AC-4, AC-7, AC-8)
  @ApiOkResponse({ type: VehicleSummaryView })
  @RequirePermission('ticket.create')
  @Get('vehicles/:id/summary')
  vehicleSummary(@Param('id', ParseUUIDPipe) id: string) {
    return this.configService.vehicleSummary(id);
  }

  // GET /vrms/mechanics/available. Load and contact details only with ticket.assign or team.manage
  @ApiOkResponse({ type: [MechanicOptionView] })
  @RequirePermission('config.read')
  @Get('mechanics/available')
  listAvailableMechanics(@CurrentAbility() ability: AppAbility) {
    return this.configService.listAvailableMechanics(ability);
  }

  // POST /vrms/mechanics/sync. The recovery path (spec 0005, AC-17): reads every VRMS user from
  // welinc-auth's directory again and restarts the feed from there. The app no longer calls it;
  // the 30 s poll keeps the list current
  @RequirePermission('team.manage')
  @Post('mechanics/sync')
  @HttpCode(HttpStatus.OK)
  syncMechanics() {
    return this.directorySync.recover();
  }

  // POST /vrms/mechanics/:authUserId/refresh (spec 0005, AC-18). The Users page calls it after
  // each save, so the picker shows the change at once instead of on the next poll
  @RequirePermission('team.manage')
  @Post('mechanics/:authUserId/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshMechanic(
    @Param('authUserId', ParseUUIDPipe) authUserId: string,
  ) {
    const row = await this.mechanicRoster.refreshOne(authUserId);
    return row
      ? { mechanicId: row.mechanicId, isActive: row.stillActive }
      : { mechanicId: null };
  }

  // GET /vrms/people (suite spec 0014, task 13a): the Users page list, every VRMS person from the
  // directory copy, so the page no longer calls welinc-auth's GET /auth/users
  @RequirePermission('team.manage')
  @Get('people')
  people() {
    return this.peopleCopy.list();
  }

  // PUT /vrms/people/:authUserId/garages (spec 0046, AC-7)
  @RequirePermission('team.garages.manage')
  @Put('people/:authUserId/garages')
  setPersonGarages(
    @Param('authUserId', ParseUUIDPipe) authUserId: string,
    @Body() dto: SetPersonGaragesDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.peopleCopy.setGarages(authUserId, dto.garageIds, req.user);
  }

  // GET /vrms/mechanics/workload (feature 57). Static path, so it sits before the :authUserId routes
  @RequirePermission('team.manage')
  @Get('mechanics/workload')
  workload(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.mechanicWork.workload(viewerOf(ability, req.user.sub));
  }

  // GET /vrms/mechanics/roster (spec 0022, AC-2). The Team section's roster; static path, before :authUserId
  @RequirePermission('mechanics.view', 'team.manage')
  @Get('mechanics/roster')
  roster(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
    @Query() query: PickedGarageQueryDto,
  ) {
    // Spec 0046, AC-12 and AC-16: the picked garage's Team; one the caller doesn't have is empty
    const garages = pickedGarages(ability, query.garageId);
    if (query.garageId && garages?.length === 0) return [];
    return this.mechanicWork.listRoster(
      garages === null ? undefined : { garages, userId: req.user.sub },
    );
  }

  // GET /vrms/mechanics/released (suite spec 0013, AC-32). The Chief dashboard's "Released after
  // account changes" notice; static path, before :authUserId
  @RequirePermission('mechanics.view', 'team.manage')
  @Get('mechanics/released')
  released(@CurrentAbility() ability: AppAbility) {
    return this.mechanicWork.recentReleases(
      new Date(),
      garagesOf(ability) === null ? undefined : readableTickets(ability),
    );
  }

  // GET /vrms/mechanics/:authUserId/open-tickets (feature 57; spec 0022, AC-3 opens it to mechanics.view)
  @RequirePermission('mechanics.view', 'team.manage')
  @Get('mechanics/:authUserId/open-tickets')
  openTickets(
    @Param('authUserId', ParseUUIDPipe) authUserId: string,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.mechanicWork.openTickets(
      authUserId,
      viewerOf(ability, req.user.sub),
    );
  }

  // PUT /vrms/mechanics/:authUserId/garage (spec 0040, AC-4; spec 0046, AC-9)
  @RequirePermission('team.garages.manage')
  @Put('mechanics/:authUserId/garage')
  setGarage(
    @Param('authUserId', ParseUUIDPipe) authUserId: string,
    @Body() dto: SetMechanicGarageDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.mechanicWork.setGarage(authUserId, dto.garageId, req.user);
  }

  // GET /vrms/mechanics/:authUserId/open-work (spec 0011, AC-32)
  @RequirePermission('team.manage')
  @Get('mechanics/:authUserId/open-work')
  openWork(@Param('authUserId', ParseUUIDPipe) authUserId: string) {
    return this.mechanicWork.openWork(authUserId);
  }

  // POST /vrms/mechanics/:authUserId/release-tickets (spec 0011, AC-33)
  @RequirePermission('team.manage')
  @Post('mechanics/:authUserId/release-tickets')
  @HttpCode(HttpStatus.OK)
  releaseTickets(
    @Param('authUserId', ParseUUIDPipe) authUserId: string,
    @Body() dto: ReleaseTicketsDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    // Spec 0046, Coverage: releasing every ticket touches every garage, so a person limited to
    // some garages can't do it
    assertEveryGarage(ability);
    return this.mechanicWork.release(authUserId, dto.reason, req.user);
  }

  // GET /vrms/config/drivers (autocomplete suggestions)
  @RequirePermission('config.read')
  @Get('config/drivers')
  listDrivers(
    @Query('q') q: string | undefined,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.configService.listDrivers(q, ability);
  }
}

/** Spec 0046, AC-16: the caller as a limited viewer of the Team, or undefined for every garage. */
function viewerOf(
  ability: AppAbility,
  userId: string,
): GarageViewer | undefined {
  const garages = garagesOf(ability);
  return garages === null ? undefined : { garages, userId };
}
