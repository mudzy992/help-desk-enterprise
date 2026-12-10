import type { SettingVisibility } from './settings.types';

export const settingsRealtimeEventNames = {
  privateMetadataUpdated: 'settings.private-metadata.updated',
} as const;

export type SettingsUpdatedRealtimePayload = {
  readonly key: string;
  readonly visibility: SettingVisibility;
  readonly occurredAt: string;
  readonly invalidatesSession: boolean;
  /**
   * W3.57 (`BA-settings-07`): the settings write that caused this event, carried
   * from the commit through the hub, the socket and the cross-instance bridge.
   *
   * Optional because a payload built by another build (or read from a message
   * written before this field existed) is still a valid invalidation: the reader
   * then knows *when* and *what*, just not *which request*. `null` says that
   * instead of leaving the field out and letting a default imply it.
   */
  readonly requestId?: string | null;
};

export type SessionInvalidatedRealtimePayload = {
  readonly occurredAt: string;
};
