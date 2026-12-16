import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import {
  INestApplication,
  RequestMethod,
  Type,
  ValidationPipe,
} from '@nestjs/common';
import {
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import {
  AiFlagStatus,
  AttachmentKind,
  IssueReviewMark,
  RepairStatus,
  TransferStatus,
} from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import {
  AccountCheck,
  type AuthUser,
  type Confirmed,
} from '../../auth/account-check';
import type { AppAction } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { PERMISSION_KEY } from '../../auth/permissions/permission.decorators';
import {
  defaultKeys,
  FakePermissions,
} from '../../auth/permissions/permissions.fake';
import { PermissionsService } from '../../auth/permissions/permissions.service';
import { PermissionSync } from '../../auth/permissions/sync/permission-sync.service';
import { SystemType } from '../../auth/roles';
import { TOKEN_VERIFIER, type UserToken } from '../../auth/verify';
import { FILE_STORE, type FileStore } from '../attachments/file-store';
import { SettingsService } from '../../settings/settings.service';
import { PrismaService } from '../../shared/prisma.service';
import { statusMovesFrom } from './ticket-transitions';

// Spec 0046, item 7 and AC-2, AC-3, AC-5: HTTP form of the garage lock route sweep against
// the real AppModule and a throwaway copy of the demo database (AI_JOBS_DB_URL).

const dbUrl = process.env['AI_JOBS_DB_URL'];
const suite = dbUrl ? describe : describe.skip;

/** The controllers whose routes take a repair ticket id (or an attachment of one). */
const TICKET_CONTROLLERS = new Set([
  'RepairsController',
  'HoldsController',
  'TimeLogController',
  'TransferRequestsController',
  'OutsourcingController',
  'AttachmentsController',
  'SuggestionsController',
  'NotificationsController',
]);

/**
 * The ticket routes and the ticket action each one checks (spec 0046). Keys are `METHOD path`.
 * Routes a service answers without a person (`@ServiceRoute`) are listed in SERVICE_ROUTES.
 */
const TICKET_ROUTES: Record<string, AppAction> = {
  'GET /vrms/repairs/:id': 'read',
  'GET /vrms/repairs/:id/timeline': 'read',
  'GET /vrms/repairs/:id/referrals': 'read',
  'PUT /vrms/repairs/:id/seen': 'read',
  'PATCH /vrms/repairs/:id/status': 'work',
  'POST /vrms/repairs/:id/status-override': 'overrideStatus',
  'PATCH /vrms/repairs/:id/issues/:issueId/knowledge': 'edit',
  'PATCH /vrms/repairs/:id/issues/:issueId/steps/:stepId': 'editChecklist',
  'PUT /vrms/repairs/:id/issues/:issueId/review': 'verify',
  'PUT /vrms/repairs/:id/issues/:issueId/fix-note': 'verify',
  'PUT /vrms/repairs/:id/issues/:issueId/steps': 'editChecklist',
  'PATCH /vrms/repairs/:id/costs': 'editCosts',
  'POST /vrms/repairs/:id/move-garage': 'assign',
  'PUT /vrms/repairs/:id/assignments': 'assign',
  'POST /vrms/repairs/:id/assignments': 'assign',
  'PATCH /vrms/repairs/:id/details': 'edit',
  'POST /vrms/repairs/:id/issues': 'edit',
  'PATCH /vrms/repairs/:id/issues/:issueId': 'edit',
  'POST /vrms/repairs/:id/issues/:issueId/remove': 'edit',
  'PUT /vrms/repairs/:id/due-date': 'editDueDate',
  'GET /vrms/repairs/:id/due-date/automatic': 'editDueDate',
  'POST /vrms/repairs/:id/due-date/automatic': 'editDueDate',
  'PATCH /vrms/repairs/:id/unlock': 'unlock',
  'POST /vrms/repairs/:id/time/start': 'manageTime',
  'POST /vrms/repairs/:id/time/pause': 'manageTime',
  'POST /vrms/repairs/:id/time/entries': 'manageTime',
  'PATCH /vrms/repairs/:id/time/entries/:entryId': 'manageTime',
  'POST /vrms/repairs/:id/time/entries/:entryId/stop': 'manageTime',
  'POST /vrms/repairs/:id/time/entries/:entryId/remove': 'manageTime',
  'POST /vrms/repairs/:id/transfer-requests': 'work',
  'POST /vrms/transfer-requests/:id/approve': 'assign',
  'POST /vrms/transfer-requests/:id/reject': 'assign',
  'POST /vrms/transfer-requests/:id/withdraw': 'work',
  'GET /vrms/repairs/:id/outsource/context': 'read',
  'POST /vrms/repairs/:id/outsource': 'outsource',
  'POST /vrms/repairs/:id/outsource/job-order': 'outsource',
  'POST /vrms/repairs/:id/outsource/close': 'outsourceCosts',
  'POST /vrms/repairs/:id/outsource/approve': 'outsourceApprove',
  'POST /vrms/repairs/:id/outsource/return': 'outsource',
  'POST /vrms/repairs/:id/outsource/bring-back': 'outsource',
  'GET /vrms/repairs/:id/attachments': 'read',
  'POST /vrms/repairs/:id/attachments': 'addFiles',
  'PATCH /vrms/repairs/:id/attachments/:attachmentId': 'addFiles',
  'DELETE /vrms/repairs/:id/attachments/:attachmentId': 'removeAny',
  'PATCH /vrms/notifications/inbox/tickets/:ticketId/read': 'read',
  'GET /vrms/ai/tickets/:ticketId/suggestions': 'read',
  'POST /vrms/ai/tickets/:ticketId/suggestions': 'read',
  'POST /vrms/ai/suggestions/:id/shown': 'read',
  'PUT /vrms/ai/suggestions/:id/flag': 'read',
  'DELETE /vrms/ai/suggestions/:id/flag': 'read',
  'POST /vrms/ai/suggestions/:id/review': 'read',
  'POST /vrms/repairs/:id/holds': 'approveHold',
  'POST /vrms/repairs/:id/holds/:holdId/confirm': 'approveHold',
  'POST /vrms/repairs/:id/holds/:holdId/reject': 'approveHold',
  'POST /vrms/repairs/:id/holds/current/resume': 'approveHold',
  'PATCH /vrms/repairs/:id/holds/current': 'approveHold',
  'POST /vrms/repairs/:id/hold-parts/add': 'editCosts',
  'GET /vrms/repairs/:id/hold-parts': 'read',
};

/**
 * Routes with a path param that take no ticket id: notification inbox rows and knowledge drafts
 * (spec 0046 scopes them elsewhere). A new route here needs a reason.
 */
const NOT_TICKET_ROUTES: Record<string, string> = {
  'PATCH /vrms/notifications/inbox/:id/read': 'an inbox row id, not a ticket',
  'PATCH /vrms/notifications/inbox/:id/unread': 'an inbox row id, not a ticket',
  'GET /vrms/ai/drafts/:entryId': 'a knowledge entry id, not a ticket',
};

/** Routes a service answers for a server (no person, so no limited Chief to refuse). */
const SERVICE_ROUTES = new Set<string>([]);

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const HTTP_METHODS: Partial<Record<RequestMethod, HttpMethod>> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
};

type DiscoveredRoute = {
  controller: Type;
  method: string;
  path: string;
  keys?: PermissionKey[];
};

function controllersOf(module: unknown, seen = new Set<unknown>()): Type[] {
  const target =
    module && typeof module === 'object' && 'module' in module
      ? module.module
      : module;
  if (!target || seen.has(target)) return [];
  seen.add(target);
  const own = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, target) ??
    []) as Type[];
  const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, target) ??
    []) as unknown[];
  return [...own, ...imports.flatMap((m) => controllersOf(m, seen))];
}

function joinPath(base: string, path: string): string {
  const parts = [base, path].filter((p) => p && p !== '/');
  return `/${parts.join('/')}`.replace(/\/+/g, '/');
}

function routesOf(controller: Type): DiscoveredRoute[] {
  const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto).flatMap((handler) => {
    const fn = proto[handler];
    if (handler === 'constructor' || typeof fn !== 'function') return [];
    const path = Reflect.getMetadata(PATH_METADATA, fn) as string | undefined;
    if (path === undefined) return [];
    return [
      {
        controller,
        method:
          HTTP_METHODS[
            Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod
          ] ?? 'UNKNOWN',
        path: joinPath(base, path),
        keys: Reflect.getMetadata(PERMISSION_KEY, fn) as
          PermissionKey[] | undefined,
      },
    ];
  });
}

const keyOf = (r: DiscoveredRoute) => `${r.method} ${r.path}`;

/** 1x1 valid PNG so multipart attachment uploads pass MIME sniffing if reached. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

/** FakePermissions with rolesHolding so NotificationsService.holderCount works on real tickets. */
class DefaultMatrixPermissions extends FakePermissions {
  rolesHolding(key: PermissionKey): string[] {
    return ['ADMIN', 'CHIEF_MECHANIC', 'MECHANIC'].filter((role) =>
      defaultKeys([role]).has(key),
    );
  }
}

const stubFileStore: FileStore = {
  configured: true,
  put: () => Promise.resolve(),
  delete: () => Promise.resolve(),
  readUrl: (key: string) => Promise.resolve(`http://localhost/blob/${key}`),
  async *list() {
    // No blobs in test store
  },
};

function startRequest(
  server: Server,
  method: HttpMethod,
  path: string,
): request.Test {
  switch (method) {
    case 'GET':
      return request(server).get(path);
    case 'POST':
      return request(server).post(path);
    case 'PUT':
      return request(server).put(path);
    case 'PATCH':
      return request(server).patch(path);
    case 'DELETE':
      return request(server).delete(path);
  }
}

type SavedFlag = {
  id: string;
  status: AiFlagStatus;
  resolvedByUserId: string | null;
  resolvedByName: string | null;
  resolvedAt: Date | null;
};

type SavedSuggestion = {
  id: string;
  shownAt: Date | null;
  hiddenAt: Date | null;
  repairIssueId: string;
  issueAiHiddenAt: Date | null;
  flags: SavedFlag[];
};

suite('ticket route HTTP sweep (spec 0046, item 7)', () => {
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const chiefId = randomUUID();
  const adminId = randomUUID();
  const requestContext = new AsyncLocalStorage<Request>();

  let app: INestApplication | undefined;
  let db: PrismaService | undefined;
  let allRoutes: DiscoveredRoute[] = [];
  let ticketRoutes: DiscoveredRoute[] = [];

  let garageP = { id: '', name: '' };
  let garageM = { id: '', name: '' };
  let ticketId = '';
  let ticketStatus: RepairStatus = RepairStatus.IN_PROGRESS;
  let ticketOdometer = 0;
  let ticketUpdatedAt = '';
  let ticketIssues: {
    id: string;
    checklistVersion: number;
    knowledgeEntryId: string | null;
  }[] = [];
  let issueId = '';
  let issueChecklistVersion = 0;
  let stepId = '';
  let timeEntryId = '';
  let transferRequestId = '';
  let attachmentId = '';
  const holdId = randomUUID();
  let suggestionId = '';
  let savedSuggestion: SavedSuggestion | null = null;

  let activeMechanicId = '';
  let activeCategoryId = '';
  let transferReasonId = '';
  let outsourceReasonId = '';

  const created = {
    garages: [] as string[],
    vehicles: [] as string[],
    people: [] as string[],
    mechanics: [] as string[],
    categories: [] as string[],
    lookups: [] as string[],
    tickets: [] as string[],
  };

  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const privateJwk = {
      ...privateKey.export({ format: 'jwk' }),
      kid: `sweep-${tag.toLowerCase()}`,
      alg: 'ES256',
    };

    Object.assign(process.env, {
      NODE_ENV: 'test',
      PORT: '3000',
      TRUST_PROXY_HOPS: '0',
      CORS_ORIGINS: 'http://localhost:8000,http://localhost:8001',
      DATABASE_URL: dbUrl,
      DB_POOL_MAX: '5',
      AUTH_ISSUER: 'http://localhost:3000/auth',
      AUTH_CLIENT_ID: 'vrms',
      AUTH_JWKS_URL: 'http://auth-service:3001/auth/.well-known/jwks.json',
      AUTH_INTERNAL_URL: 'http://auth-service:3001',
      AUTH_CLIENT_PRIVATE_KEY: JSON.stringify(privateJwk),
      SUITE_GATEWAY_INTERNAL_URL: 'http://api-gateway:3000',
      WEB_APP_URL: 'http://localhost:8001',
      API_PUBLIC_URL: 'http://localhost:3000',
      PORTAL_URL: 'http://localhost:8000',
      AUTH_PUBLIC_URL: 'http://localhost:3000/auth',
      SESSION_COOKIE_SECURE: 'false',
      API_DOCS_ENABLED: 'false',
      AI_PROVIDER: 'gemini',
      SENTRY_TEST_ROUTES: 'false',
      NOTIFY_SMTP_SECURE: 'false',
    });
    for (const optionalVar of [
      'GEMINI_API_KEY',
      'STORAGE_CONNECTION_STRING',
      'STORAGE_ACCOUNT_URL',
      'STORAGE_PUBLIC_URL',
      'SENTRY_DSN',
      'SENTRY_ENVIRONMENT',
      'SENTRY_RELEASE',
      'NOTIFY_SMTP_HOST',
      'NOTIFY_SMTP_USER',
      'NOTIFY_SMTP_PASS',
      'NOTIFY_SMTP_FROM',
      'NOTIFY_MAIL_REDIRECT',
      'EXPO_ACCESS_TOKEN',
    ]) {
      delete process.env[optionalVar];
    }

    const appModulePath = '../../app.module';
    const { AppModule } = (await import(
      appModulePath
    )) as typeof import('../../app.module');
    allRoutes = controllersOf(AppModule).flatMap(routesOf);
    ticketRoutes = allRoutes.filter(
      (r) =>
        TICKET_CONTROLLERS.has(r.controller.name) &&
        r.path.includes(':') &&
        !(keyOf(r) in NOT_TICKET_ROUTES),
    );

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(TOKEN_VERIFIER)
      .useValue({
        verify: (): Promise<UserToken> => {
          const req = requestContext.getStore();
          const sub =
            req?.header('x-test-user') ??
            '00000000-0000-4000-8000-0000000000f1';
          const role = req?.header('x-test-role') ?? 'CHIEF_MECHANIC';
          return Promise.resolve({
            tokenUse: 'user',
            sub,
            email: `${sub}@welinc.test`,
            aud: 'VRMS',
            clientId: 'vrms',
            roles: [{ role, system: SystemType.VRMS }],
            exp: Math.floor(Date.now() / 1000) + 3600,
            jti: `jti-${sub}`,
            sid: `sid-${sub}-${role}`,
          });
        },
      })
      .overrideProvider(AccountCheck)
      .useValue({
        whenConfirmed: () => undefined,
        forget: () => undefined,
        confirm: (_raw: string, token: UserToken): Promise<Confirmed> => {
          const user: AuthUser = {
            sub: token.sub,
            email: token.email,
            name: `Sweep Caller ${tag}`,
            system: SystemType.VRMS,
            roles: token.roles.map((r) => ({
              role: r.role,
              system: r.system,
            })),
          };
          return Promise.resolve({ user, fresh: false });
        },
      })
      .overrideProvider(PermissionsService)
      .useClass(DefaultMatrixPermissions)
      .overrideProvider(PermissionSync)
      .useValue({
        tick: () => Promise.resolve({ kind: 'skipped' as const }),
        whenApplied: () => undefined,
      })
      .overrideProvider(FILE_STORE)
      .useValue(stubFileStore)
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.use((req: Request, _res: Response, next: NextFunction) => {
      requestContext.run(req, next);
    });
    app.useGlobalPipes(
      new ValidationPipe({
        forbidNonWhitelisted: true,
        transform: true,
        whitelist: true,
      }),
    );
    await app.init();

    const scheduler = app.get(SchedulerRegistry);
    for (const name of [...scheduler.getIntervals()]) {
      scheduler.deleteInterval(name);
    }
    for (const name of [...scheduler.getTimeouts()]) {
      scheduler.deleteTimeout(name);
    }
    for (const name of [...scheduler.getCronJobs().keys()]) {
      scheduler.deleteCronJob(name);
    }

    await app.get(SettingsService).load();
    const prisma = app.get(PrismaService);
    db = prisma;

    let activeGarages = await prisma.garage.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    while (activeGarages.length < 2) {
      const label = activeGarages.length === 0 ? 'P' : 'M';
      const g = await prisma.garage.create({
        data: { name: `Sweep Garage ${label} ${tag}` },
        select: { id: true, name: true },
      });
      created.garages.push(g.id);
      activeGarages = [...activeGarages, g];
    }

    const category = await prisma.issueCategory.findFirst({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { sortOrder: 'asc' },
    });
    if (category) {
      activeCategoryId = category.id;
    } else {
      const c = await prisma.issueCategory.create({
        data: {
          name: `Sweep System ${tag}`,
          nameKey: `sweep system ${tag.toLowerCase()}`,
          sortOrder: 999,
        },
        select: { id: true },
      });
      created.categories.push(c.id);
      activeCategoryId = c.id;
    }

    const transferReason = await prisma.lookupValue.findFirst({
      where: {
        list: 'transfer_reason',
        isActive: true,
        NOT: { nameKey: 'other' },
      },
      select: { id: true },
      orderBy: { sortOrder: 'asc' },
    });
    if (transferReason) {
      transferReasonId = transferReason.id;
    } else {
      const tr = await prisma.lookupValue.create({
        data: {
          list: 'transfer_reason',
          name: `Sweep Transfer ${tag}`,
          nameKey: `sweep transfer ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
        select: { id: true },
      });
      created.lookups.push(tr.id);
      transferReasonId = tr.id;
    }

    const outsourceReason = await prisma.lookupValue.findFirst({
      where: { list: 'outsource_reason', isActive: true },
      select: { id: true },
      orderBy: { sortOrder: 'asc' },
    });
    if (outsourceReason) {
      outsourceReasonId = outsourceReason.id;
    } else {
      const or = await prisma.lookupValue.create({
        data: {
          list: 'outsource_reason',
          name: `Sweep Outsource ${tag}`,
          nameKey: `sweep outsource ${tag.toLowerCase()}`,
          sortOrder: 99,
        },
        select: { id: true },
      });
      created.lookups.push(or.id);
      outsourceReasonId = or.id;
    }

    const mechanic = await prisma.mechanic.findFirst({
      where: { isActive: true, assignable: true },
      select: { id: true, authUserId: true, name: true },
      orderBy: { createdAt: 'asc' },
    });
    let crewUserId = mechanic?.authUserId ?? '';
    const crewName = mechanic?.name ?? `Sweep Crew ${tag}`;
    if (mechanic) {
      activeMechanicId = mechanic.id;
    } else {
      crewUserId = randomUUID();
      created.people.push(crewUserId);
      await prisma.vrmsPerson.create({
        data: {
          authUserId: crewUserId,
          name: crewName,
          email: `sweep.crew.${tag.toLowerCase()}@welinc.test`,
          roles: ['MECHANIC'],
          temporaryRoles: [],
          isActive: true,
          deleted: false,
        },
      });
      const m = await prisma.mechanic.create({
        data: {
          authUserId: crewUserId,
          name: crewName,
          email: `sweep.crew.${tag.toLowerCase()}@welinc.test`,
          role: 'MECHANIC',
          assignable: true,
          isLead: false,
          isActive: true,
          garageId: activeGarages[0].id,
        },
        select: { id: true },
      });
      created.mechanics.push(m.id);
      activeMechanicId = m.id;
    }

    const candidateInclude = {
      garage: { select: { id: true, name: true } },
      issues: {
        orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
        include: {
          steps: { orderBy: { position: 'asc' as const }, take: 1 },
        },
      },
      timeEntries: {
        where: { removedAt: null },
        orderBy: { createdAt: 'asc' as const },
        take: 1,
      },
      transferRequests: {
        orderBy: { createdAt: 'desc' as const },
      },
      attachments: {
        where: { deletedAt: null },
        orderBy: { createdAt: 'asc' as const },
        take: 1,
      },
      aiSuggestions: {
        orderBy: { createdAt: 'desc' as const },
        include: {
          flags: true,
        },
      },
    };

    let candidates = await prisma.repairTicket.findMany({
      where: {
        garage: { isActive: true, deletedAt: null },
        issues: { some: {} },
      },
      include: candidateInclude,
    });

    if (candidates.length === 0) {
      const targetGarage = activeGarages[0];
      const vehicle = await prisma.vehicle.create({
        data: {
          plateNumber: `SWP${tag}`,
          model: 'Sweep Truck',
          garageId: targetGarage.id,
          isActive: true,
        },
        select: { id: true },
      });
      created.vehicles.push(vehicle.id);

      const started = new Date(Date.now() - 2 * 3_600_000);
      const ended = new Date(Date.now() - 3_600_000);
      const createdIssueId = randomUUID();
      const createdAttId = randomUUID();
      const fallbackTicket = await prisma.repairTicket.create({
        data: {
          repairNumber: `REP-SWP-${tag}`,
          repairStatus: RepairStatus.IN_PROGRESS,
          workStartedAt: started,
          vehicleId: vehicle.id,
          garageId: targetGarage.id,
          odometer: 12_500,
          assignments: {
            create: [
              {
                mechanicId: activeMechanicId,
                assignedAt: started,
              },
            ],
          },
          issues: {
            create: [
              {
                id: createdIssueId,
                categoryId: activeCategoryId,
                description: `[System] Wear: Brake pedal feels soft ${tag}`,
                steps: {
                  create: [
                    {
                      position: 1,
                      text: 'Check master cylinder fluid level',
                    },
                  ],
                },
              },
            ],
          },
          timeEntries: {
            create: [
              {
                mechanicId: activeMechanicId,
                startedAt: started,
                endedAt: ended,
                capAt: new Date(started.getTime() + 12 * 3_600_000),
                startSource: 'WEB',
                endSource: 'WEB',
                endReason: 'PAUSE',
              },
            ],
          },
          transferRequests: {
            create: [
              {
                mechanicId: activeMechanicId,
                requestedByUserId: crewUserId,
                requestedByName: crewName,
                reasonId: transferReasonId,
                status: TransferStatus.PENDING,
              },
            ],
          },
          attachments: {
            create: [
              {
                id: createdAttId,
                kind: AttachmentKind.VEHICLE_PHOTO,
                storageKey: `tickets/sweep-${tag.toLowerCase()}/${createdAttId}/file.jpg`,
                fileName: 'before.jpg',
                mimeType: 'image/jpeg',
                sizeBytes: TINY_PNG.length,
                sha256: 'a'.repeat(64),
                uploadedByUserId: crewUserId,
                uploadedByName: crewName,
              },
            ],
          },
          aiSuggestions: {
            create: [
              {
                repairIssueId: createdIssueId,
                kind: 'AI_GUESS',
                aiStatus: 'READY',
                inputHash: 'b'.repeat(64),
                embedModel: 'gemini-embedding-2',
                trigger: 'BACKGROUND',
                isCurrent: true,
              },
            ],
          },
        },
        include: candidateInclude,
      });
      created.tickets.push(fallbackTicket.id);
      candidates = [fallbackTicket];
    }

    const richness = (c: (typeof candidates)[number]): number =>
      (c.aiSuggestions.length > 0 ? 16 : 0) +
      (c.transferRequests.some((tr) => tr.status === TransferStatus.PENDING)
        ? 8
        : c.transferRequests.length > 0
          ? 4
          : 0) +
      (c.attachments.length > 0 ? 4 : 0) +
      (c.issues.some((i) => i.steps.length > 0) ? 2 : 0) +
      (c.timeEntries.length > 0 ? 1 : 0);

    candidates.sort((a, b) => {
      const aInProg = a.repairStatus === RepairStatus.IN_PROGRESS ? 1 : 0;
      const bInProg = b.repairStatus === RepairStatus.IN_PROGRESS ? 1 : 0;
      if (aInProg !== bInProg) return bInProg - aInProg;
      const diff = richness(b) - richness(a);
      if (diff !== 0) return diff;
      return a.repairNumber.localeCompare(b.repairNumber);
    });

    const picked = candidates[0];
    garageP = picked.garage;
    garageM = activeGarages.find((g) => g.id !== garageP.id)!;

    ticketId = picked.id;
    ticketStatus = picked.repairStatus;
    ticketOdometer = picked.odometer;
    ticketUpdatedAt = picked.updatedAt.toISOString();
    ticketIssues = picked.issues.map((i) => ({
      id: i.id,
      checklistVersion: i.checklistVersion,
      knowledgeEntryId: i.knowledgeEntryId,
    }));

    const primaryIssue =
      picked.issues.find((i) => i.steps.length > 0) ?? picked.issues[0];
    issueId = primaryIssue.id;
    issueChecklistVersion = primaryIssue.checklistVersion;
    stepId = primaryIssue.steps[0]?.id ?? randomUUID();
    timeEntryId = picked.timeEntries[0]?.id ?? randomUUID();

    const pendingTransfer = picked.transferRequests.find(
      (tr) => tr.status === TransferStatus.PENDING,
    );
    transferRequestId =
      pendingTransfer?.id ?? picked.transferRequests[0]?.id ?? randomUUID();
    attachmentId = picked.attachments[0]?.id ?? randomUUID();

    const pickedSuggestion =
      picked.aiSuggestions.find(
        (s) => !s.flags.some((f) => f.status === AiFlagStatus.OPEN),
      ) ?? picked.aiSuggestions[0];
    if (pickedSuggestion) {
      suggestionId = pickedSuggestion.id;
      if (!created.tickets.includes(picked.id)) {
        const sugIssue = await prisma.repairIssue.findUniqueOrThrow({
          where: { id: pickedSuggestion.repairIssueId },
          select: { aiHiddenAt: true },
        });
        savedSuggestion = {
          id: pickedSuggestion.id,
          shownAt: pickedSuggestion.shownAt,
          hiddenAt: pickedSuggestion.hiddenAt,
          repairIssueId: pickedSuggestion.repairIssueId,
          issueAiHiddenAt: sugIssue.aiHiddenAt,
          flags: pickedSuggestion.flags.map((f) => ({
            id: f.id,
            status: f.status,
            resolvedByUserId: f.resolvedByUserId,
            resolvedByName: f.resolvedByName,
            resolvedAt: f.resolvedAt,
          })),
        };
      }
    } else {
      suggestionId = randomUUID();
    }

    created.people.push(chiefId, adminId);
    await prisma.vrmsPerson.createMany({
      data: [
        {
          authUserId: chiefId,
          name: `Sweep Chief ${tag}`,
          email: `sweep.chief.${tag.toLowerCase()}@welinc.test`,
          roles: ['CHIEF_MECHANIC'],
          temporaryRoles: [],
          isActive: true,
          deleted: false,
        },
        {
          authUserId: adminId,
          name: `Sweep Admin ${tag}`,
          email: `sweep.admin.${tag.toLowerCase()}@welinc.test`,
          roles: ['ADMIN'],
          temporaryRoles: [],
          isActive: true,
          deleted: false,
        },
      ],
    });
    await prisma.personGarage.create({
      data: {
        authUserId: chiefId,
        garageId: garageM.id,
      },
    });
  }, 60_000);

  afterAll(async () => {
    if (db) {
      try {
        if (savedSuggestion) {
          await db.aiIssueSuggestion.update({
            where: { id: savedSuggestion.id },
            data: {
              shownAt: savedSuggestion.shownAt,
              hiddenAt: savedSuggestion.hiddenAt,
            },
          });
          await db.repairIssue.update({
            where: { id: savedSuggestion.repairIssueId },
            data: { aiHiddenAt: savedSuggestion.issueAiHiddenAt },
          });
          for (const f of savedSuggestion.flags) {
            await db.aiFlag.update({
              where: { id: f.id },
              data: {
                status: f.status,
                resolvedByUserId: f.resolvedByUserId,
                resolvedByName: f.resolvedByName,
                resolvedAt: f.resolvedAt,
              },
            });
          }
        }
        await db.aiFlag.deleteMany({
          where: { userId: { in: created.people } },
        });
        await db.ticketView.deleteMany({
          where: { userId: { in: created.people } },
        });
        await db.notification.deleteMany({
          where: { recipientUserId: { in: created.people } },
        });
        if (created.tickets.length > 0) {
          await db.attachment.deleteMany({
            where: { repairTicketId: { in: created.tickets } },
          });
          const rogueAudits = await db.auditLog.count({
            where: { repairTicketId: { in: created.tickets } },
          });
          if (rogueAudits > 0) {
            // Only needed if a broken route wrote an audit row on a created fallback ticket
            await db.$executeRawUnsafe(
              'ALTER TABLE audit_logs DISABLE TRIGGER USER',
            );
            try {
              await db.$executeRaw`DELETE FROM audit_logs WHERE repair_ticket_id = ANY(${created.tickets}::uuid[])`;
            } finally {
              await db.$executeRawUnsafe(
                'ALTER TABLE audit_logs ENABLE TRIGGER USER',
              );
            }
          }
          await db.repairTicket.deleteMany({
            where: { id: { in: created.tickets } },
          });
        }
        if (created.vehicles.length > 0) {
          await db.vehicle.deleteMany({
            where: { id: { in: created.vehicles } },
          });
        }
        await db.personGarage.deleteMany({
          where: { authUserId: { in: created.people } },
        });
        await db.mechanic.deleteMany({
          where: {
            OR: [
              { id: { in: created.mechanics } },
              { authUserId: { in: created.people } },
            ],
          },
        });
        await db.vrmsPerson.deleteMany({
          where: { authUserId: { in: created.people } },
        });
        if (created.lookups.length > 0) {
          await db.lookupValue.deleteMany({
            where: { id: { in: created.lookups } },
          });
        }
        if (created.categories.length > 0) {
          await db.issueCategory.deleteMany({
            where: { id: { in: created.categories } },
          });
        }
        if (created.garages.length > 0) {
          await db.garage.deleteMany({
            where: { id: { in: created.garages } },
          });
        }
      } finally {
        if (app) {
          await app.close();
          app = undefined;
        }
      }
    } else if (app) {
      await app.close();
    }
  });

  async function snapshotTicketState() {
    const prisma = db!;
    const [
      ticket,
      auditCount,
      chiefViewCount,
      issues,
      stepRows,
      assignmentCount,
      timeEntryCount,
      transfers,
      outsourcedCount,
      attachments,
      aiJobCount,
      suggestions,
      flags,
      chiefNotifCount,
    ] = await Promise.all([
      prisma.repairTicket.findUniqueOrThrow({
        where: { id: ticketId },
        select: {
          updatedAt: true,
          lastActivityAt: true,
          repairStatus: true,
          garageId: true,
          isUnlocked: true,
        },
      }),
      prisma.auditLog.count({ where: { repairTicketId: ticketId } }),
      prisma.ticketView.count({
        where: { repairTicketId: ticketId, userId: chiefId },
      }),
      prisma.repairIssue.findMany({
        where: { repairTicketId: ticketId },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          updatedAt: true,
          checklistVersion: true,
          reviewMark: true,
          fixNoteCheckedAt: true,
          aiHiddenAt: true,
        },
      }),
      prisma.repairIssueStep.findMany({
        where: { repairIssue: { repairTicketId: ticketId } },
        orderBy: { id: 'asc' },
        select: { id: true, text: true, checkedAt: true, position: true },
      }),
      prisma.ticketAssignment.count({ where: { repairTicketId: ticketId } }),
      prisma.timeEntry.count({ where: { repairTicketId: ticketId } }),
      prisma.transferRequest.findMany({
        where: { repairTicketId: ticketId },
        orderBy: { id: 'asc' },
        select: { id: true, status: true, decidedAt: true },
      }),
      prisma.outsourcedJob.count({ where: { repairTicketId: ticketId } }),
      prisma.attachment.findMany({
        where: { repairTicketId: ticketId },
        orderBy: { id: 'asc' },
        select: { id: true, kind: true, deletedAt: true },
      }),
      prisma.aiJob.count({ where: { repairTicketId: ticketId } }),
      prisma.aiIssueSuggestion.findMany({
        where: { repairTicketId: ticketId },
        orderBy: { id: 'asc' },
        select: { id: true, shownAt: true, hiddenAt: true },
      }),
      prisma.aiFlag.findMany({
        where: { suggestion: { repairTicketId: ticketId } },
        orderBy: { id: 'asc' },
        select: { id: true, status: true, resolvedAt: true },
      }),
      prisma.notification.count({
        where: {
          repairTicketId: ticketId,
          recipientUserId: chiefId,
          readAt: { not: null },
        },
      }),
    ]);

    return {
      updatedAt: ticket.updatedAt.toISOString(),
      lastActivityAt: ticket.lastActivityAt.toISOString(),
      repairStatus: ticket.repairStatus,
      garageId: ticket.garageId,
      isUnlocked: ticket.isUnlocked,
      auditCount,
      chiefViewCount,
      issues: issues.map((i) => ({
        ...i,
        updatedAt: i.updatedAt.toISOString(),
        fixNoteCheckedAt: i.fixNoteCheckedAt?.toISOString() ?? null,
        aiHiddenAt: i.aiHiddenAt?.toISOString() ?? null,
      })),
      steps: stepRows.map((s) => ({
        ...s,
        checkedAt: s.checkedAt?.toISOString() ?? null,
      })),
      assignmentCount,
      timeEntryCount,
      transfers: transfers.map((tr) => ({
        ...tr,
        decidedAt: tr.decidedAt?.toISOString() ?? null,
      })),
      outsourcedCount,
      attachments: attachments.map((a) => ({
        ...a,
        deletedAt: a.deletedAt?.toISOString() ?? null,
      })),
      aiJobCount,
      suggestions: suggestions.map((s) => ({
        ...s,
        shownAt: s.shownAt?.toISOString() ?? null,
        hiddenAt: s.hiddenAt?.toISOString() ?? null,
      })),
      flags: flags.map((f) => ({
        ...f,
        resolvedAt: f.resolvedAt?.toISOString() ?? null,
      })),
      chiefNotifCount,
    };
  }

  function resolvePath(routeKey: string, pattern: string): string {
    if (routeKey.startsWith('POST /vrms/transfer-requests/:id/')) {
      return pattern.replace(':id', transferRequestId);
    }
    if (
      routeKey.includes('/vrms/ai/suggestions/:id/') ||
      routeKey.endsWith('/vrms/ai/suggestions/:id')
    ) {
      return pattern.replace(':id', suggestionId);
    }
    return pattern
      .replace(':ticketId', ticketId)
      .replace(':id', ticketId)
      .replace(':holdId', holdId)
      .replace(':issueId', issueId)
      .replace(':stepId', stepId)
      .replace(':entryId', timeEntryId)
      .replace(':attachmentId', attachmentId);
  }

  function bodyFor(routeKey: string): Record<string, unknown> | undefined {
    const now = Date.now();
    switch (routeKey) {
      case 'GET /vrms/repairs/:id':
      case 'GET /vrms/repairs/:id/timeline':
      case 'GET /vrms/repairs/:id/referrals':
      case 'GET /vrms/repairs/:id/due-date/automatic':
      case 'GET /vrms/repairs/:id/outsource/context':
      case 'GET /vrms/repairs/:id/attachments':
      case 'GET /vrms/repairs/:id/hold-parts':
      case 'DELETE /vrms/repairs/:id/attachments/:attachmentId':
      case 'GET /vrms/ai/tickets/:ticketId/suggestions':
      case 'DELETE /vrms/ai/suggestions/:id/flag':
      case 'POST /vrms/transfer-requests/:id/withdraw':
      case 'POST /vrms/repairs/:id/outsource/job-order':
      case 'PATCH /vrms/notifications/inbox/tickets/:ticketId/read':
      case 'POST /vrms/ai/suggestions/:id/shown':
        return undefined;

      case 'PUT /vrms/repairs/:id/seen':
        return { upTo: new Date(now).toISOString() };

      case 'PATCH /vrms/repairs/:id/status': {
        const nextStatus =
          statusMovesFrom(ticketStatus)[0]?.to ?? RepairStatus.CANCELLED;
        return {
          status: nextStatus,
          lastUpdatedAt: ticketUpdatedAt,
          remarks: 'Needs another floor inspection.',
          cancellationReason: 'Cancelled during verification check.',
          closingOdometer: ticketOdometer + 10,
          resolutions: ticketIssues.slice(0, 10).map((iss) => ({
            issueId: iss.id,
            resolutionNote: 'Inspected assembly and replaced worn seal.',
            ...(iss.knowledgeEntryId ? { followedKnownFix: true } : {}),
          })),
        };
      }

      case 'POST /vrms/repairs/:id/status-override':
        return {
          status:
            ticketStatus === RepairStatus.OPEN
              ? RepairStatus.CANCELLED
              : RepairStatus.OPEN,
          reason: 'Administrative status check on ticket',
          expectedStatus: ticketStatus,
        };

      case 'PATCH /vrms/repairs/:id/issues/:issueId/knowledge':
        return {
          knowledgeEntryId: null,
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PATCH /vrms/repairs/:id/issues/:issueId/steps/:stepId':
        return { checked: true };

      case 'PUT /vrms/repairs/:id/issues/:issueId/review':
        return {
          mark: IssueReviewMark.GOOD,
          note: 'Checked repair work',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PUT /vrms/repairs/:id/issues/:issueId/fix-note':
        return {
          choice: 'EDIT',
          text: 'Replaced worn seal and confirmed line pressure.',
        };

      case 'PUT /vrms/repairs/:id/issues/:issueId/steps':
        return {
          checklistVersion: issueChecklistVersion,
          steps: [{ text: 'Inspect lines and fittings for leaks' }],
        };

      case 'PATCH /vrms/repairs/:id/costs':
        return {
          isLumpSum: true,
          partsCost: 500,
          laborCost: 300,
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PUT /vrms/repairs/:id/assignments':
        return {
          mechanics: [{ id: activeMechanicId }],
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/assignments':
        return {
          mechanics: [{ id: activeMechanicId }],
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PATCH /vrms/repairs/:id/details':
        return {
          priority: 'HIGH',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/issues':
        return {
          categoryId: activeCategoryId,
          rootCause: 'Wear',
          description: 'Brake lining worn past service limit',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PATCH /vrms/repairs/:id/issues/:issueId':
        return {
          categoryId: activeCategoryId,
          text: 'Wear: Brake lining worn past service limit',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/issues/:issueId/remove':
        return {
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PUT /vrms/repairs/:id/due-date':
        return {
          dueAt: new Date(now + 2 * 86_400_000).toISOString(),
          reason: 'Waiting for replacement part delivery',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/due-date/automatic':
        return {
          reason: 'Returning ticket to automatic due date',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'PATCH /vrms/repairs/:id/unlock':
        return {
          unlockReason: 'Correcting recorded closing details',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/time/start':
        return {
          entryId: randomUUID(),
          source: 'WEB',
        };

      case 'POST /vrms/repairs/:id/time/pause':
        return {
          entryId: timeEntryId,
          source: 'WEB',
        };

      case 'POST /vrms/repairs/:id/time/entries':
        return {
          mechanicId: activeMechanicId,
          startedAt: new Date(now - 3_600_000).toISOString(),
          endedAt: new Date(now - 1_800_000).toISOString(),
          reason: 'Recording missed shift clock entry',
        };

      case 'PATCH /vrms/repairs/:id/time/entries/:entryId':
        return {
          endedAt: new Date(now - 900_000).toISOString(),
          reason: 'Adjusting clock end timestamp',
        };

      case 'POST /vrms/repairs/:id/time/entries/:entryId/stop':
        return {
          reason: 'Stopping clock left running on break',
        };

      case 'POST /vrms/repairs/:id/time/entries/:entryId/remove':
        return {
          reason: 'Removing time logged on wrong repair',
        };

      case 'POST /vrms/repairs/:id/transfer-requests':
        return {
          reasonId: transferReasonId,
          note: 'Needs diagnostic tool on another bay',
        };

      case 'POST /vrms/transfer-requests/:id/approve':
        return {
          replacementMechanicId: activeMechanicId,
        };

      case 'POST /vrms/transfer-requests/:id/reject':
        return {
          reason: 'Keep this repair on the current bay',
        };

      case 'POST /vrms/repairs/:id/outsource':
        return {
          vmmsProviderId: randomUUID(),
          reasonId: outsourceReasonId,
          workRequested: 'Machine cylinder head and pressure test block',
          sentAt: new Date(now - 60_000).toISOString(),
          expectedAt: new Date(now + 3 * 86_400_000).toISOString(),
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/outsource/close':
        return {
          receiptIds: [attachmentId],
          finalCost: 4500,
          returnedAt: new Date(now).toISOString(),
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/outsource/approve':
        return {
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/outsource/return':
        return {
          reason: 'Attached receipt total does not match invoice',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/outsource/bring-back':
        return {
          reason: 'Shop turnaround is longer than needed',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/move-garage':
        return {
          garageId: garageM.id,
          reason: 'Moving the ticket to the other garage',
          keepMechanics: false,
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/holds':
        return {
          reasonId: randomUUID(),
          expectedAt: new Date(now + 2 * 86_400_000).toISOString(),
          parts: [{ name: 'Brake pads', quantity: 2 }],
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/holds/:holdId/confirm':
        return { lastUpdatedAt: ticketUpdatedAt };

      case 'POST /vrms/repairs/:id/holds/:holdId/reject':
        return {
          reason: 'Parts are already in stock',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/holds/current/resume':
        return { lastUpdatedAt: ticketUpdatedAt };

      case 'PATCH /vrms/repairs/:id/holds/current':
        return {
          expectedAt: new Date(now + 3 * 86_400_000).toISOString(),
          reason: 'Supplier moved the delivery date',
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/hold-parts/add':
        return {
          lines: [{ holdPartId: randomUUID(), unitCost: 100, quantity: 1 }],
          lastUpdatedAt: ticketUpdatedAt,
        };

      case 'POST /vrms/repairs/:id/attachments':
        // Handled via multipart upload below
        return undefined;

      case 'PATCH /vrms/repairs/:id/attachments/:attachmentId':
        return {
          kind: AttachmentKind.PROOF,
        };

      case 'POST /vrms/ai/tickets/:ticketId/suggestions':
        return {
          issueId,
        };

      case 'PUT /vrms/ai/suggestions/:id/flag':
        return {
          reason: 'WRONG_PROBLEM',
        };

      case 'POST /vrms/ai/suggestions/:id/review':
        return {
          decision: 'KEEP',
        };

      default:
        throw new Error(`No request body configured for route ${routeKey}`);
    }
  }

  it('lists every route that takes a ticket id', () => {
    const found = new Set(ticketRoutes.map(keyOf));
    const unlisted = [...found].filter(
      (k) => !(k in TICKET_ROUTES) && !SERVICE_ROUTES.has(k),
    );
    expect(unlisted).toEqual([]);
  });

  it('has no table row for a route that no longer exists', () => {
    const exists = new Set(allRoutes.map(keyOf));
    const stale = [
      ...Object.keys(TICKET_ROUTES),
      ...Object.keys(NOT_TICKET_ROUTES),
      ...SERVICE_ROUTES,
    ].filter((k) => !exists.has(k));
    expect(stale).toEqual([]);
  });

  it('positive control: Admin reads the Garage P ticket (200) and Chief gets 403 OTHER_GARAGE', async () => {
    const server = app!.getHttpServer() as Server;
    const path = `/vrms/repairs/${ticketId}`;

    const adminRes = await request(server)
      .get(path)
      .set('authorization', 'Bearer test')
      .set('x-test-user', adminId)
      .set('x-test-role', 'ADMIN');
    expect(adminRes.status).toBe(200);
    expect(adminRes.body).toMatchObject({ id: ticketId });

    const chiefRes = await request(server)
      .get(path)
      .set('authorization', 'Bearer test')
      .set('x-test-user', chiefId)
      .set('x-test-role', 'CHIEF_MECHANIC');
    expect(chiefRes.status).toBe(403);
    expect(chiefRes.body).toMatchObject({ code: 'OTHER_GARAGE' });
  });

  /**
   * Routes that rightly answer a limited Chief on another garage's ticket, with why. They still
   * must leave the ticket's state unchanged.
   */
  const ANSWERS_OTHER_GARAGE: Record<string, string> = {
    // Marks the caller's own bell items about the ticket read: their own inbox, no ticket data
    'PATCH /vrms/notifications/inbox/tickets/:ticketId/read': 'own inbox',
    // The knowledge base's To review queue stays company wide (AC-24)
    'POST /vrms/ai/suggestions/:id/review': 'company wide review',
  };

  const routeCases = Object.keys(TICKET_ROUTES);

  it.each(routeCases)(
    '%s refuses a limited Chief on another garage ticket with 403 or 404 and writes nothing',
    async (routeKey) => {
      const space = routeKey.indexOf(' ');
      const method = routeKey.slice(0, space) as HttpMethod;
      const pattern = routeKey.slice(space + 1);
      const urlPath = resolvePath(routeKey, pattern);
      const server = app!.getHttpServer() as Server;

      const before = await snapshotTicketState();

      let req = startRequest(server, method, urlPath)
        .set('authorization', 'Bearer test')
        .set('x-test-user', chiefId)
        .set('x-test-role', 'CHIEF_MECHANIC');

      if (routeKey === 'POST /vrms/repairs/:id/attachments') {
        req = req.field('kind', 'PHOTO').attach('file', TINY_PNG, {
          filename: 'sweep.png',
          contentType: 'image/png',
        });
      } else {
        const body = bodyFor(routeKey);
        if (body !== undefined) {
          req = req.send(body);
        }
      }

      const res = await req;
      const after = await snapshotTicketState();

      if (
        !(routeKey in ANSWERS_OTHER_GARAGE) &&
        res.status !== 403 &&
        res.status !== 404
      ) {
        throw new Error(
          `Expected 403 or 404 from ${routeKey}, got ${res.status}: ${JSON.stringify(res.body)} (writesUnchanged=${JSON.stringify(after) === JSON.stringify(before)})`,
        );
      }
      expect(after).toEqual(before);
    },
  );
});
