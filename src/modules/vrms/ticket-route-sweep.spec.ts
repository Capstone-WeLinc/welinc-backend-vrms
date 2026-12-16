import 'reflect-metadata';
import { Type } from '@nestjs/common';
import {
  MODULE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { AppModule } from '../../app.module';
import {
  buildAbility,
  type AppAction,
} from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { PERMISSION_KEY } from '../../auth/permissions/permission.decorators';
import { subject } from '@casl/ability';
import type { RepairTicket } from '@prisma/client';

// Spec 0046, item 7 and AC-2, AC-3, AC-5. Every route that takes a ticket id is listed below
// with the ticket action the service checks. A new ticket route that is not listed fails this
// test. The listed action must be refused to a Marikina Chief on a Pulilan ticket.
//
// This checks the policy each route relies on, not the HTTP answer: a route's 403 or 404 comes
// from its service, which the throwaway-database specs cover.

const MARIKINA = 'aaaaaaaa-0000-4000-8000-000000000001';
const PULILAN = 'aaaaaaaa-0000-4000-8000-000000000002';
const CHIEF_ID = 'cccccccc-0000-4000-8000-000000000003';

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
 * The ticket routes and the ticket action each one checks. Keys are `METHOD path`.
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

/** Routes a service answers for a server (no person, so no Marikina Chief to refuse). */
const SERVICE_ROUTES = new Set<string>([]);

const HTTP_METHODS: Partial<Record<RequestMethod, string>> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
};

type Route = {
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

function joinPath(base: string, path: string) {
  const parts = [base, path].filter((p) => p && p !== '/');
  return `/${parts.join('/')}`.replace(/\/+/g, '/');
}

function routesOf(controller: Type): Route[] {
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

const allRoutes = controllersOf(AppModule).flatMap(routesOf);
const keyOf = (r: Route) => `${r.method} ${r.path}`;
const ticketRoutes = allRoutes.filter(
  (r) =>
    TICKET_CONTROLLERS.has(r.controller.name) &&
    r.path.includes(':') &&
    !(keyOf(r) in NOT_TICKET_ROUTES),
);

/** A ticket in `garageId`, assigned to nobody. */
const ticketAt = (garageId: string) =>
  subject('RepairTicket', {
    id: 't1',
    garageId,
    assignments: [],
  } as unknown as RepairTicket);

describe('ticket route sweep (spec 0046, item 7)', () => {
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

  const cases = Object.entries(TICKET_ROUTES);
  it.each(cases)(
    '%s refuses a Marikina Chief the ticket action on a Pulilan ticket',
    (route, action) => {
      const chief = buildAbility(
        CHIEF_ID,
        new Set<PermissionKey>([
          'ticket.view_all',
          'ticket.administer',
          'ticket.assign',
          'ticket.verify',
          'ticket.edit',
          'ticket.work',
          'ticket.hold.approve',
          'ticket.costs.edit',
        ]),
        [MARIKINA],
      );
      expect(chief.can(action, ticketAt(PULILAN))).toBe(false);
    },
  );
});
