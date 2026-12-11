import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { Authenticated } from '../../auth/permissions/permission.decorators';
import { BackgroundPoll } from '../../auth/person-activity';
import { ApiGenericErrors, ApiUserToken } from '../../openapi/decorators';
import { PickedGarageQueryDto } from './dto/picked-garage-query.dto';
import { NavCountsService } from './nav-counts.service';

/** `GET /vrms/nav/counts`: each present only for a sub page the caller can see. */
export class NavCountsResponse {
  @ApiProperty({
    required: false,
    description: 'All open (ticket.view_all); follows garageId',
  })
  open?: number;

  @ApiProperty({
    required: false,
    description:
      'Waiting for sign off: For verification, minus tickets the caller is assigned to (ticket.view_all); follows garageId',
  })
  signoff?: number;

  @ApiProperty({
    required: false,
    description:
      'Assigned to me: open tickets assigned to the caller (ticket.view_all and the roster)',
  })
  mine?: number;

  @ApiProperty({
    required: false,
    description:
      "In progress: the caller's Assigned, In progress or On hold tickets (ticket.view)",
  })
  active?: number;

  @ApiProperty({
    required: false,
    description:
      "Sent back to me: the caller's In progress tickets with a send back in force (ticket.view)",
  })
  sentBack?: number;

  @ApiProperty({
    required: false,
    description:
      'At outside shops: Outsourced and Pending approval tickets, the same list as view=atShop (ticket.view_all); follows garageId',
  })
  atShop?: number;

  @ApiProperty({
    required: false,
    description:
      'Referrals from VMMS waiting for a decision, scoped like GET /vrms/referrals (integration.respond); follows garageId',
  })
  referrals?: number;

  @ApiProperty({
    required: false,
    description: 'Fix library suggestions waiting for review (knowledge.edit)',
  })
  suggestions?: number;

  @ApiProperty({
    required: false,
    description:
      'To review rows: needs review, from mechanics, ticket changes (knowledge.edit)',
  })
  knowledgeReview?: number;
}

// VRMS spec 0027, AC-5 and AC-7: the sidebar's counts. Any signed in VRMS user may ask; each
// count is gated by its own key, so a user with no keys gets {}.
@ApiTags('Navigation')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/nav')
export class NavCountsController {
  constructor(private readonly navCounts: NavCountsService) {}

  @ApiOkResponse({ type: NavCountsResponse })
  @Authenticated()
  // Spec 0050, AC-27: refreshed every 60 s, so it never counts as activity
  @BackgroundPoll()
  @Get('counts')
  @Header('Cache-Control', 'no-store')
  counts(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
    @Query() query: PickedGarageQueryDto,
  ) {
    return this.navCounts.counts(req.user.sub, ability, query.garageId);
  }
}
