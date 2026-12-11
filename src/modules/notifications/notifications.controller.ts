import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  MessageEvent,
  Param,
  ParseArrayPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBody,
  ApiExtraModels,
  ApiOkResponse,
  ApiProduces,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { Observable } from 'rxjs';
import type { AuthUser } from '../../auth/account-check';
import { Authenticated } from '../../auth/permissions/permission.decorators';
import { BackgroundPoll } from '../../auth/person-activity';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';
import { PrismaService } from '../../shared/prisma.service';
import {
  BadgeCountsReply,
  CountsReply,
  FlatInboxReply,
  GroupedInboxReply,
} from './dto/inbox-responses';
import { InboxQueryDto } from './dto/inbox-query.dto';
import { PreferenceChangeDto, PreferencesReply } from './dto/preferences.dto';
import { PreferencesService } from './preferences.service';
import {
  PushDeviceReply,
  RegisterPushDeviceDto,
  UnregisterPushDeviceDto,
} from './push/push-device.dto';
import { PushDevicesService } from './push/push-devices.service';
import { PushDeviceThrottlerGuard } from './push/push-throttler.guard';
import { InboxService } from './inbox.service';
import { NotificationBus, STREAMS_PER_PERSON } from './notification-bus';
import {
  bearerExpiry,
  openStream,
  streamLifetime,
} from './notification-stream';

type Req = Request & { user: AuthUser };

// Spec 0031, API surface. Any VRMS session may use these, for its own rows only: the person is
// always the token's user, never a value from the request (AC-21). Every reply is no-store (AC-30).
@ApiTags('Notifications')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/notifications')
export class NotificationsController {
  constructor(
    private readonly inbox: InboxService,
    private readonly bus: NotificationBus,
    private readonly prisma: PrismaService,
    private readonly preferences: PreferencesService,
    private readonly pushDevices: PushDevicesService,
  ) {}

  @ApiExtraModels(FlatInboxReply, GroupedInboxReply)
  @ApiOkResponse({
    description:
      '`view=flat` (the shape VMMS uses, AC-27) or `view=grouped` (the bell, AC-7)',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(FlatInboxReply) },
        { $ref: getSchemaPath(GroupedInboxReply) },
      ],
    },
  })
  @ApiErrors(400, ['INVALID_CURSOR', null])
  @Authenticated()
  @Get('inbox')
  @Header('Cache-Control', 'no-store')
  list(@Req() req: Req, @Query() query: InboxQueryDto) {
    const grouped = query.view === 'grouped';
    const filter = query.filter ?? (grouped ? 'unread' : 'all');
    if (grouped) {
      return this.inbox.grouped(req.user.sub, {
        filter,
        limit: query.limit ?? 20,
        cursor: query.cursor,
      });
    }
    return this.inbox.flat(req.user.sub, {
      filter,
      limit: query.limit ?? 30,
      cursor: query.cursor,
      ticketId: query.ticketId,
    });
  }

  @ApiOkResponse({ type: BadgeCountsReply })
  @Authenticated()
  // Spec 0050, AC-27: polled while the stream is down, so it never counts as activity
  @BackgroundPoll()
  @Get('inbox/count')
  @Header('Cache-Control', 'no-store')
  async count(@Req() req: Req) {
    const { unread, unreadGroups } = await this.inbox.counts(req.user.sub);
    return { unread, unreadGroups };
  }

  @ApiOkResponse({ type: CountsReply })
  @Authenticated()
  @Patch('inbox/read-all')
  @Header('Cache-Control', 'no-store')
  readAll(@Req() req: Req) {
    return this.inbox.markAllRead(req.user.sub);
  }

  @ApiOkResponse({ type: CountsReply })
  @Authenticated()
  @Patch('inbox/tickets/:ticketId/read')
  @Header('Cache-Control', 'no-store')
  readTicket(
    @Req() req: Req,
    @Param('ticketId', ParseUUIDPipe) ticketId: string,
  ) {
    return this.inbox.markTicketRead(req.user.sub, ticketId);
  }

  @ApiOkResponse({ type: CountsReply })
  @ApiErrors(404, ['NOTIFICATION_NOT_FOUND'])
  @Authenticated()
  @Patch('inbox/:id/read')
  @Header('Cache-Control', 'no-store')
  read(@Req() req: Req, @Param('id', ParseUUIDPipe) id: string) {
    return this.inbox.markRead(req.user.sub, id);
  }

  @ApiOkResponse({ type: CountsReply })
  @ApiErrors(404, ['NOTIFICATION_NOT_FOUND'])
  @Authenticated()
  @Patch('inbox/:id/unread')
  @Header('Cache-Control', 'no-store')
  unread(@Req() req: Req, @Param('id', ParseUUIDPipe) id: string) {
    return this.inbox.markUnread(req.user.sub, id);
  }

  @ApiOkResponse({ type: PreferencesReply })
  @Authenticated()
  @Get('preferences')
  @Header('Cache-Control', 'no-store')
  getPreferences(@Req() req: Req) {
    return this.preferences.view(req.user);
  }

  @ApiBody({
    type: [PreferenceChangeDto],
    description:
      'Only the types you change. A left out field stays, `null` clears your choice (Reset to defaults sends null for every type in the view), a boolean stores it. Any catalog type is accepted, also one you cannot receive today.',
  })
  @ApiOkResponse({ type: PreferencesReply })
  @ApiErrors(422, ['UNKNOWN_TYPE', 'TYPE_LOCKED'])
  @Authenticated()
  @Put('preferences')
  @Header('Cache-Control', 'no-store')
  putPreferences(
    @Req() req: Req,
    @Body(
      new ParseArrayPipe({
        items: PreferenceChangeDto,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    )
    changes: PreferenceChangeDto[],
  ) {
    return this.preferences.update(req.user, changes);
  }

  // VRMS spec 0035, AC-18: the caller's phone. Any VRMS session may register its own phone; the
  // person is the token's user. 10 a minute per person.
  @ApiOkResponse({ type: PushDeviceReply })
  @ApiErrors(429, ['PUSH_DEVICE_RATE_LIMITED'])
  @Authenticated()
  @UseGuards(PushDeviceThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Put('push-devices')
  @Header('Cache-Control', 'no-store')
  registerPushDevice(@Req() req: Req, @Body() dto: RegisterPushDeviceDto) {
    return this.pushDevices.register(req.user.sub, dto);
  }

  // AC-18: sign out calls this before it clears the session; only the caller's own row goes
  @Authenticated()
  @Post('push-devices/unregister')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unregisterPushDevice(
    @Req() req: Req,
    @Body() dto: UnregisterPushDeviceDto,
  ): Promise<void> {
    await this.pushDevices.unregister(req.user.sub, dto.expoToken);
  }

  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description:
      'Server sent events: `notification` ({ item, counts }), `read` ({ ids | ticketId | all | resync, counts }), `unread` ({ id, counts }), `permissions` ({}), `ticket` ({ ids } or { all }, ids only), `queue` ({ q }), and `ping` ({}) every 25 s. Ends after 150 to 180 s or at token expiry; reconnect at once.',
  })
  @ApiErrors(429, ['STREAM_LIMIT'])
  @Authenticated()
  // Spec 0050, AC-27: reconnects every few minutes on its own, so it never counts as activity
  @BackgroundPoll()
  @Sse('stream')
  stream(@Req() req: Req): Observable<MessageEvent> {
    const userId = req.user.sub;
    if (this.bus.openCount(userId) >= STREAMS_PER_PERSON) {
      throw new HttpException(
        {
          statusCode: 429,
          code: 'STREAM_LIMIT',
          message:
            'Too many open notification streams. Close a VRMS tab and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // Nest's SSE reply already sends no-store and X-Accel-Buffering: no (the gateway passes each
    // event straight through)
    return openStream({
      userId,
      lifetimeMs: streamLifetime(
        bearerExpiry(req.headers.authorization),
        Date.now(),
      ),
      bus: this.bus,
      inbox: this.inbox,
      prisma: this.prisma,
    });
  }
}
