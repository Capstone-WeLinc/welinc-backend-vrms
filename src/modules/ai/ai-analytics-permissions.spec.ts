import { PERMISSION_KEY } from '../../auth/permissions/permission.decorators';
import { AnalyticsController } from '../analytics/analytics.controller';
import { SuggestionsController } from './suggestions/suggestions.controller';

// Spec 0013, AC-1 and AC-17: the permission on each route is the boundary. A route with none
// is denied, so a missing or wrong key here is a real hole.
function keysOf(proto: object, method: string): string[] | undefined {
  const handler = (proto as Record<string, object>)[method];
  return Reflect.getMetadata(PERMISSION_KEY, handler) as string[] | undefined;
}

function handlersOf(proto: object) {
  return Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');
}

describe('SuggestionsController route permissions', () => {
  const proto = SuggestionsController.prototype;

  it('opens the AI outcomes with analytics.view, as they show on Analytics', () => {
    expect(keysOf(proto, 'outcomesView')).toEqual(['analytics.view']);
  });

  it('every handler declares a permission', () => {
    for (const name of handlersOf(proto)) {
      expect(keysOf(proto, name)).toBeDefined();
    }
  });
});

describe('AnalyticsController route permissions', () => {
  const proto = AnalyticsController.prototype;
  const handlers = handlersOf(proto);

  // Spec 0038, 0001 AC-14 adds outsourcing; spec 0043 adds choices, numbers and number
  it('serves the twelve analytics routes', () => {
    expect([...handlers].sort()).toEqual([
      'aging',
      'choices',
      'costTrends',
      'garageCosts',
      'issueFrequency',
      'number',
      'numbers',
      'outsourcing',
      'statusBreakdown',
      'summary',
      'vehicleKpis',
      'velocity',
    ]);
  });

  it.each(handlers)('%s needs analytics.view', (method) => {
    expect(keysOf(proto, method)).toEqual(['analytics.view']);
  });
});
