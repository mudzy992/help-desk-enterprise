import type { TFunction } from "i18next";
import type { TranslationKey } from "@/i18n/translation-key";

/*
  W3.82 (`BA-clog-18`): three different facts, one nullable name.

  The change-log read model has said since W3.73 (`BA-clog-09`) *who* wrote a row:
  `system` (a scheduler, nobody to name), `user` (`deleted` once the account is
  gone, `erased` once an erasure replaced the label) and `unknown` (a row older
  than the snapshot, whose name is taken from the live account and may be gone).
  The panels ignored all of that and printed `actorDisplayName ?? "unknown actor"`
  — so a deletion, a scheduler run and a legacy row all read the same, and the
  ticket timeline went further and called every nameless actor "System".

  A fallback cannot recover a fact the payload already carries, so the payload is
  what the label is built from. The key set is a parameter because each surface
  names its own strings (the repository keeps i18n keys per feature).
*/
export type ChangeLogActorFields = {
  readonly actorType?: "system" | "user" | "unknown" | null;
  readonly actorDisplayName?: string | null;
  readonly actorDeleted?: boolean;
  readonly actorLabelErased?: boolean;
};

export type ChangeLogActorLabelKeys = {
  readonly system: TranslationKey;
  readonly deleted: TranslationKey;
  readonly deletedWithName: TranslationKey;
  readonly erased: TranslationKey;
  readonly unknown: TranslationKey;
  readonly unknownWithName: TranslationKey;
  /** A live account whose display name is missing: named, not deleted. */
  readonly nameless: TranslationKey;
};

/**
 * The marker an erasure writes in place of a name (`changeLogActorErasedLabel`).
 * Kept here as well so a row that predates the flag but carries the marker is not
 * shown as if the marker were somebody's name.
 */
const erasedLabel = "[erased]";

export function changeLogActorLabel(
  actor: ChangeLogActorFields,
  keys: ChangeLogActorLabelKeys,
  t: TFunction,
): string {
  const name =
    actor.actorDisplayName === null || actor.actorDisplayName === undefined
      ? null
      : actor.actorDisplayName.trim();
  const usableName = name === null || name.length === 0 || name === erasedLabel ? null : name;
  if (actor.actorLabelErased === true || name === erasedLabel) {
    return t(keys.erased);
  }
  if (actor.actorType === "system") {
    return t(keys.system);
  }
  if (actor.actorType === "unknown") {
    return usableName === null ? t(keys.unknown) : t(keys.unknownWithName, { name: usableName });
  }
  if (actor.actorDeleted === true) {
    return usableName === null ? t(keys.deleted) : t(keys.deletedWithName, { name: usableName });
  }
  if (usableName !== null) {
    return usableName;
  }
  /*
    A `user` row nobody can name: an older response, or an account whose display
    name is empty. Calling it "System" would invent an actor and calling it
    "deleted" would invent a deletion, so the row says what is true — the name is
    missing.
  */
  return actor.actorType === "user" ? t(keys.nameless) : t(keys.unknown);
}
