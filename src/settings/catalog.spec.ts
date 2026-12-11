import {
  MODULES,
  moduleKey,
  SETTINGS_CATALOG,
  settingEntry,
  valueProblem,
  type SettingEntry,
} from './catalog';

import {
  emailSettingKey,
  NOTIFICATION_TYPES,
  pushSettingKey,
} from '../modules/notifications/notification-catalog';

// Spec 0012, AC-1: the one definition of settings

describe('SETTINGS_CATALOG', () => {
  it('holds exactly the entries of the specs, in order (0042 AC-29, 0044, 0038 AC-41, 0034 AC-11, 0012 AC-1, 0013 AC-18, 0015 AC-4, 0016 AC-8, 0017 AC-5 and AC-9, 0018 AC-3 to AC-6 and AC-10, 0029 AC-3, AC-21 and AC-23, 0030 AC-2 and AC-11, 0031 AC-20)', () => {
    expect(SETTINGS_CATALOG.map((entry) => entry.key)).toEqual([
      'module.ai',
      'module.analytics',
      'module.knowledge',
      'knowledge.min_samples',
      'knowledge.repeat_threshold',
      'knowledge.repeat_window_days',
      'knowledge.group_min_size',
      'knowledge.review_months',
      'knowledge.rate_min_uses',
      'knowledge.rate_warn_percent',
      'knowledge.skip_min_offers',
      'knowledge.skip_warn_percent',
      'knowledge.reason_repeat_count',
      'ai.embed_catchup_days',
      'ai.known_fix_match',
      'ai.similar_floor',
      'ai.repeat_match',
      'ai.group_match',
      'ai.manual_runs_per_day',
      'ai.pause_after_failures',
      'ai.pause_minutes',
      'ai.usage_log_days',
      'ai.background_suggestions',
      'ai.note_tidy',
      'analytics.min_repairs',
      'tickets.require_costs_to_close',
      'tickets.odometer_jump_warn_km',
      'tickets.require_before_photo_to_start',
      'tickets.require_after_photo_to_send',
      'tickets.require_after_photo_to_close',
      'tickets.protect_before_photos',
      'tickets.due_hours_critical',
      'tickets.due_hours_high',
      'tickets.due_hours_medium',
      'tickets.due_hours_low',
      'tickets.due_soon_hours',
      'tickets.repeat_repair_days',
      'uploads.max_file_mb',
      'uploads.max_vehicle_photos',
      'uploads.max_after_photos',
      'uploads.max_documents',
      'integration.retryWindowHours',
      'integration.deliveryRetentionDays',
      'fleet.reconcileMinutes',
      'repairs.repeatCount',
      'repairs.repeatWindowDays',
      'outsource.approvalThreshold',
      'outsource.overAuthorizedPercent',
      'notifications.email.ticket_assigned',
      'notifications.email.ticket_unassigned',
      'notifications.email.transfer_requested',
      'notifications.email.transfer_approved',
      'notifications.email.transfer_rejected',
      'notifications.email.outsource_approval_needed',
      'notifications.email.outsource_approved',
      'notifications.email.outsource_returned',
      'notifications.email.ticket_sent_back',
      'notifications.email.ticket_verify_requested',
      'notifications.email.ticket_verified',
      'notifications.email.ticket_cancelled',
      'notifications.email.ticket_moved_garage',
      'notifications.email.ticket_status_overridden',
      'notifications.email.ticket_override_verification',
      'notifications.email.ticket_priority_changed',
      'notifications.email.ticket_due_changed',
      'notifications.email.ticket_due_soon',
      'notifications.email.ticket_overdue',
      'notifications.email.referral_received',
      'notifications.email.expedite_received',
      'notifications.email.retirement_requested',
      'notifications.email.retirement_decided',
      'notifications.email.report_ready',
      'notifications.email.report_subscription_paused',
      'notifications.email.knowledge_flag_outcome',
      'notifications.email.timelog_auto_stopped',
      'notifications.email.hold_requested',
      'notifications.email.hold_confirmed',
      'notifications.email.hold_rejected',
      'notifications.email.hold_late',
      'notifications.email.person_account_deleted',
      'notifications.push.ticket_assigned',
      'notifications.push.ticket_unassigned',
      'notifications.push.transfer_requested',
      'notifications.push.transfer_approved',
      'notifications.push.transfer_rejected',
      'notifications.push.outsource_approval_needed',
      'notifications.push.outsource_approved',
      'notifications.push.outsource_returned',
      'notifications.push.ticket_sent_back',
      'notifications.push.ticket_verify_requested',
      'notifications.push.ticket_verified',
      'notifications.push.ticket_cancelled',
      'notifications.push.ticket_moved_garage',
      'notifications.push.ticket_status_overridden',
      'notifications.push.ticket_override_verification',
      'notifications.push.ticket_priority_changed',
      'notifications.push.ticket_due_changed',
      'notifications.push.ticket_due_soon',
      'notifications.push.ticket_overdue',
      'notifications.push.referral_received',
      'notifications.push.expedite_received',
      'notifications.push.retirement_requested',
      'notifications.push.retirement_decided',
      'notifications.push.report_ready',
      'notifications.push.report_subscription_paused',
      'notifications.push.knowledge_flag_outcome',
      'notifications.push.timelog_auto_stopped',
      'notifications.push.hold_requested',
      'notifications.push.hold_confirmed',
      'notifications.push.hold_rejected',
      'notifications.push.hold_late',
      'notifications.push.person_account_deleted',
      'notifications.email_delay_minutes',
      'notifications.read_retention_days',
      'notifications.unread_retention_days',
      // Spec 0041, AC-36
      'reports.subscription_hour',
      // Spec 0039
      'timelog.shift_start',
      'timelog.shift_end',
      'timelog.overtime_max_hours',
      'timelog.backdate_max_minutes',
      'timelog.usual_time_flag_percent',
      'timelog.entered_gap_flag_percent',
      // Spec 0047, AC-24
      'dashboard.signoff_wait_hours',
      // Spec 0049, AC-15
      'tickets.hold_confirm_hours',
      'tickets.hold_max_days',
      'dashboard.phone_app_url',
    ]);
  });

  it('has one email default per notification type, on only for assigned, transfer requested (0034 AC-11) and overdue (0031 AC-20)', () => {
    for (const type of NOTIFICATION_TYPES) {
      const entry = settingEntry(emailSettingKey(type));
      expect(entry?.type).toBe('boolean');
    }
    const on = SETTINGS_CATALOG.filter(
      (e) => e.key.startsWith('notifications.email.') && e.default === true,
    ).map((e) => e.key);
    expect(on).toEqual([
      'notifications.email.ticket_assigned',
      'notifications.email.transfer_requested',
      // Spec 0038, 0004 AC-44 and AC-46
      'notifications.email.outsource_approval_needed',
      'notifications.email.outsource_returned',
      'notifications.email.ticket_overdue',
      // Spec 0041, AC-37 and AC-38
      'notifications.email.report_ready',
      'notifications.email.report_subscription_paused',
      // Spec 0049, AC-19
      'notifications.email.hold_requested',
      'notifications.email.hold_rejected',
      'notifications.email.hold_late',
    ]);
  });

  it('has one push default per notification type, on for the work, transfer and deadline alerts (0035 AC-20)', () => {
    for (const type of NOTIFICATION_TYPES) {
      expect(settingEntry(pushSettingKey(type))?.type).toBe('boolean');
    }
    const on = SETTINGS_CATALOG.filter(
      (e) => e.key.startsWith('notifications.push.') && e.default === true,
    ).map((e) => e.key);
    expect(on).toEqual([
      'notifications.push.ticket_assigned',
      'notifications.push.ticket_unassigned',
      'notifications.push.transfer_requested',
      'notifications.push.transfer_approved',
      'notifications.push.transfer_rejected',
      'notifications.push.ticket_sent_back',
      'notifications.push.ticket_verify_requested',
      'notifications.push.ticket_cancelled',
      'notifications.push.ticket_moved_garage',
      'notifications.push.ticket_status_overridden',
      'notifications.push.ticket_due_soon',
      'notifications.push.ticket_overdue',
      'notifications.push.timelog_auto_stopped',
      'notifications.push.hold_requested',
      'notifications.push.hold_confirmed',
      'notifications.push.hold_rejected',
      'notifications.push.hold_late',
    ]);
  });

  it('holds the email delay and retention limits of 0031 AC-20', () => {
    const limits = (key: string) => {
      const e = settingEntry(key);
      return e?.type === 'int' ? [e.min, e.default, e.max] : null;
    };
    expect(limits('notifications.email_delay_minutes')).toEqual([0, 10, 60]);
    expect(limits('notifications.read_retention_days')).toEqual([7, 90, 365]);
    expect(limits('notifications.unread_retention_days')).toEqual([
      30, 180, 365,
    ]);
  });

  it('has no key twice', () => {
    const keys = SETTINGS_CATALOG.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('defaults every module to on, which the Python service relies on (AC-17)', () => {
    const modules = SETTINGS_CATALOG.filter((entry) => entry.kind === 'module');
    expect(modules).toHaveLength(MODULES.length);
    for (const entry of modules) expect(entry.default).toBe(true);
  });

  it('gives every module a key per module name and a list of what it hides (AC-22)', () => {
    for (const name of MODULES) {
      const entry = settingEntry(moduleKey(name));
      expect(entry?.kind).toBe('module');
      if (entry?.kind === 'module')
        expect(entry.hides.length).toBeGreaterThan(0);
    }
  });

  it('keeps every value default inside its own range and whole', () => {
    for (const entry of SETTINGS_CATALOG) {
      if (entry.kind !== 'value' || entry.type !== 'int') continue;
      expect(entry.min).toBeLessThan(entry.max);
      expect(entry.default).toBeGreaterThanOrEqual(entry.min);
      expect(entry.default).toBeLessThanOrEqual(entry.max);
      expect(Number.isInteger(entry.default)).toBe(true);
    }
  });

  it('ties every value to a real module for the "module is off" note (AC-23)', () => {
    for (const entry of SETTINGS_CATALOG) {
      if (entry.kind === 'value' && 'module' in entry && entry.module) {
        expect(MODULES).toContain(entry.module);
      }
    }
  });
});

describe('settingEntry and moduleKey', () => {
  it('finds an entry by key and answers undefined for an unknown key', () => {
    expect(settingEntry('knowledge.min_samples')?.label).toMatch(/typical/i);
    expect(settingEntry('knowledge.nope')).toBeUndefined();
  });

  it('builds the module key from the module name', () => {
    expect(moduleKey('knowledge')).toBe('module.knowledge');
  });
});

describe('valueProblem', () => {
  const int = settingEntry('knowledge.min_samples') as SettingEntry;
  const bool = settingEntry('module.ai') as SettingEntry;

  it('accepts a whole number inside the range, including both ends (AC-6)', () => {
    expect(valueProblem(int, 1)).toBeNull();
    expect(valueProblem(int, 20)).toBeNull();
  });

  it.each([
    [0, 'must be between 1 and 20'],
    [21, 'must be between 1 and 20'],
    [2.5, 'must be a whole number'],
    ['3', 'must be a number'],
    [true, 'must be a number'],
    [null, 'must be a number'],
    [Number.NaN, 'must be a number'],
    [Infinity, 'must be a number'],
  ])('refuses %p for an int with "%s"', (value, problem) => {
    expect(valueProblem(int, value)).toBe(problem);
  });

  it('accepts only true or false for a module', () => {
    expect(valueProblem(bool, true)).toBeNull();
    expect(valueProblem(bool, false)).toBeNull();
    expect(valueProblem(bool, 1)).toBe('must be true or false');
    expect(valueProblem(bool, 'true')).toBe('must be true or false');
  });

  it('validates dashboard.signoff_wait_hours and dashboard.phone_app_url (spec 0047, AC-24)', () => {
    const wait = settingEntry('dashboard.signoff_wait_hours')!;
    expect(wait).toMatchObject({
      group: 'Thresholds',
      type: 'int',
      default: 24,
      min: 1,
      max: 168,
    });
    expect(valueProblem(wait, 1)).toBeNull();
    expect(valueProblem(wait, 168)).toBeNull();
    expect(valueProblem(wait, 0)).toBe('must be between 1 and 168');

    const url = settingEntry('dashboard.phone_app_url')!;
    expect(url).toMatchObject({
      type: 'url',
      default:
        'https://github.com/Capstone-WeLinc/welinc-mobile-vrms_vmms/releases/latest/download/welinc-garage.apk',
      allowEmpty: true,
    });
    expect(valueProblem(url, '')).toBeNull();
    expect(valueProblem(url, url.default)).toBeNull();
    expect(valueProblem(url, 'javascript:alert(1)')).toBe(
      'must be an http or https URL',
    );
    expect(valueProblem(url, 'not a url')).toBe('must be an http or https URL');
    expect(valueProblem(url, 42)).toBe('must be a string');
  });
});
