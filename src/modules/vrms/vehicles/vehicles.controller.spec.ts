import 'reflect-metadata';
import { PERMISSION_KEY } from '../../../auth/permissions/permission.decorators';
import { VehiclesController } from './vehicles.controller';

// Spec 0020, AC-14: every vehicle endpoint needs vehicle.manage, and nothing else opens it.
// Spec 0029, AC-4: the toggle and the type edit are gone; only the two reads are left.
// The guard reads this metadata (spec 0011, AC-7); a route with none is denied.

const proto = VehiclesController.prototype as unknown as Record<
  string,
  (...args: never[]) => unknown
>;

function keysOf(method: string) {
  return Reflect.getMetadata(PERMISSION_KEY, proto[method]) as
    string[] | undefined;
}

describe('VehiclesController permissions (AC-14)', () => {
  it.each(['list', 'changes'])('%s needs exactly vehicle.manage', (method) => {
    expect(keysOf(method)).toEqual(['vehicle.manage']);
  });

  // Spec 0036, AC-12: the truck history opens to ticket readers; the service narrows mechanics
  it('history needs a ticket read key or vehicle.manage', () => {
    expect(keysOf('history')).toEqual([
      'ticket.view',
      'ticket.view_all',
      'vehicle.manage',
    ]);
  });

  it('leaves no route without a key', () => {
    const methods = Object.getOwnPropertyNames(proto).filter(
      (name) => name !== 'constructor' && typeof proto[name] === 'function',
    );
    expect(methods.length).toBe(3);
    for (const method of methods) {
      expect(keysOf(method)).toBeDefined();
    }
  });
});
