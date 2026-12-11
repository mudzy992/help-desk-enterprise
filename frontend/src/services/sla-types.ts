import type { ChangeLogDiffChange } from "@/lib/change-log/change-log-diff-view";

export type WeeklyHours = {
  readonly [weekday: string]: readonly { readonly start: string; readonly end: string }[];
};

export type SlaHoliday = {
  readonly id?: string;
  readonly date: string;
  readonly name: string;
};

export type BusinessHoursCalendar = {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly timezone: string;
  readonly weeklyHours: WeeklyHours;
  readonly isActive: boolean;
  readonly holidays: readonly SlaHoliday[];
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type SlaProfile = {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly calendarTimezone: string;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type SlaRule = {
  readonly id: string;
  readonly slaProfileId: string;
  readonly priority: string;
  readonly responseMinutes: number;
  readonly resolutionMinutes: number;
  readonly evaluationOrder: number;
  readonly organizationalUnitId: string | null;
  readonly organizationalUnitPath: string | null;
  readonly serviceId: string | null;
  readonly serviceName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type SlaChangeLogEntry = {
  readonly id: string;
  readonly reason: string;
  readonly actorUserId: string | null;
  readonly actorDisplayName: string | null;
  /** W3.82 (`BA-clog-18`): see `RoutingChangeLogEntry.actorType`. */
  readonly actorType: "system" | "user" | "unknown";
  readonly actorSubject: string | null;
  readonly actorDeleted: boolean;
  readonly actorLabelErased: boolean;
  readonly createdAt: string;
  /** `null` when the row cannot be interpreted (see `RoutingChangeLogEntry`). */
  readonly diff: {
    readonly action: string;
    readonly changes: readonly ChangeLogDiffChange[];
  } | null;
  readonly diffStatus: "current" | "legacy" | "sealed" | "unsupported" | "invalid";
  /** Why the content was removed, for a `sealed` row. */
  readonly diffSealedReason: string | null;
  /**
   * W3.78 (`BA-clog-14`): the row's place in the total order (a decimal string,
   * because a `BIGINT` would lose precision as a JSON number), the request that
   * wrote it and the cause it names. `null` means the writer had none.
   */
  readonly sequence: string | null;
  readonly requestId: string | null;
  readonly causationId: string | null;
  readonly diffVersion: number | null;
  readonly diffDroppedEntries: number;
};

export type CalendarWriteInput = {
  readonly key?: string;
  readonly name: string;
  readonly timezone: string;
  readonly weeklyHours: WeeklyHours;
  readonly holidays: readonly SlaHoliday[];
  readonly isActive: boolean;
  readonly reason: string;
};

export type ProfileWriteInput = {
  readonly key?: string;
  readonly name: string;
  readonly description: string;
  readonly calendarId: string;
  readonly isActive: boolean;
  readonly reason: string;
};

export type RuleWriteInput = {
  readonly slaProfileId?: string;
  readonly priority: string;
  readonly responseMinutes: number;
  readonly resolutionMinutes: number;
  readonly evaluationOrder: number;
  readonly organizationalUnitId: string;
  readonly serviceId: string;
  readonly reason: string;
};

export type SlaEscalationRule = {
  readonly id: string;
  readonly slaProfileId: string;
  readonly triggerOffsetMinutes: number;
  readonly level: number;
  readonly targetGroupId: string | null;
  readonly targetRole: string | null;
  readonly targetUserId: string | null;
  /** notify the current on-call agent of the target group. */
  readonly targetOnCall?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type EscalationRuleWriteInput = {
  readonly slaProfileId?: string;
  readonly triggerOffsetMinutes: number;
  readonly targetGroupId: string;
  readonly targetRole: string;
  readonly targetUserId: string;
  readonly targetOnCall?: boolean;
  readonly reason: string;
};

export type SlaComplianceProfileRow = {
  readonly slaProfileId: string;
  readonly profileKey: string;
  readonly profileName: string;
  readonly sampleCount: number;
  readonly responseCompliancePercent: number | null;
  readonly resolutionCompliancePercent: number | null;
};

export type SlaComplianceBreakdownRow = {
  readonly slaProfileId: string;
  readonly dimensionId: string | null;
  readonly dimensionName: string | null;
  readonly sampleCount: number;
  readonly responseCompliancePercent: number | null;
  readonly resolutionCompliancePercent: number | null;
};

export type SlaOpenBreachCounts = {
  readonly response: number;
  readonly resolution: number;
};

export type SlaComplianceResponse = {
  readonly window: { readonly from: string; readonly to: string };
  readonly profiles: readonly SlaComplianceProfileRow[];
  readonly byUnit: readonly SlaComplianceBreakdownRow[];
  readonly byService: readonly SlaComplianceBreakdownRow[];
  readonly byGroup: readonly SlaComplianceBreakdownRow[];
  readonly openBreached: SlaOpenBreachCounts;
};

export type SlaComplianceQuery = {
  readonly organizationalUnitId: string;
  readonly days?: number;
};
