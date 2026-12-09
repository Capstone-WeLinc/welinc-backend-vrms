import {
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import { OutsideShopsResponse, ShopJobsResponse } from '../dto/outsourcing.dto';
import { OutsideShopsDirectoryService } from './outside-shops-directory.service';

/**
 * Spec 0038, 0001 AC-9 to AC-12: VMMS's outside shops with VRMS's own numbers. ticket.outsource
 * opens it; the service also needs ticket.view_all (shop jobs are reached through tickets).
 */
@ApiTags('Outside shop jobs')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/outside-shops')
export class OutsideShopsController {
  constructor(private readonly directory: OutsideShopsDirectoryService) {}

  @ApiOkResponse({ type: OutsideShopsResponse })
  @ApiQuery({
    name: 'period',
    required: false,
    enum: ['month', 'quarter', 'year', 'all'],
  })
  @ApiQuery({ name: 'garageId', required: false })
  @ApiErrors(400, [null])
  @ApiErrors(403, [null])
  @RequirePermission('ticket.outsource')
  @Get()
  list(
    @Query('period') period: string | undefined,
    @CurrentAbility() ability: AppAbility,
    @Query('garageId', new ParseUUIDPipe({ optional: true }))
    garageId: string | undefined,
  ) {
    return this.directory.list(period, ability, new Date(), garageId);
  }

  @ApiOkResponse({ type: ShopJobsResponse })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'garageId', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiErrors(400, [null])
  @ApiErrors(403, [null])
  @RequirePermission('ticket.outsource')
  @Get(':vmmsProviderId/jobs')
  jobs(
    @Param('vmmsProviderId', ParseUUIDPipe) vmmsProviderId: string,
    @Query('cursor', new ParseUUIDPipe({ optional: true }))
    cursor: string | undefined,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @CurrentAbility() ability: AppAbility,
    @Query('garageId', new ParseUUIDPipe({ optional: true }))
    garageId: string | undefined,
  ) {
    return this.directory.jobs(
      vmmsProviderId,
      cursor,
      limit,
      ability,
      garageId,
    );
  }
}
