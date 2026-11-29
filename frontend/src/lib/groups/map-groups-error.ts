import { mapDomainApiError } from "@/lib/map-domain-api-error";

export type GroupsErrorKey =
  | "groups.errorUnauthorized"
  | "groups.errorForbidden"
  | "groups.errorNotFound"
  | "groups.errorValidation"
  | "groups.errorDependencies"
  | "groups.errorFallbackConflict"
  | "groups.errorFlagInUse"
  | "groups.errorSoleFallback"
  | "groups.errorActiveTickets"
  | "groups.errorMemberExists"
  | "groups.errorMemberIneligible"
  | "groups.errorMemberMissing"
  | "groups.errorGeneric";

const codeKeys: Partial<Record<string, GroupsErrorKey>> = {
  INVALID_CREDENTIALS: "groups.errorUnauthorized",
  FORBIDDEN: "groups.errorForbidden",
  NOT_FOUND: "groups.errorNotFound",
  USER_NOT_FOUND: "groups.errorNotFound",
  ORGANIZATIONAL_UNIT_NOT_FOUND: "groups.errorNotFound",
  INVALID_NAME: "groups.errorValidation",
  SOLE_FALLBACK_GROUP: "groups.errorSoleFallback",
  HAS_ACTIVE_TICKETS: "groups.errorActiveTickets",
  HAS_DEPENDENCIES: "groups.errorDependencies",
  LAST_FALLBACK_GROUP: "groups.errorSoleFallback",
  FALLBACK_CONFLICT: "groups.errorFallbackConflict",
  // W2.40 (`BA-groups-05`): the problem/CAB flag is a module switch, not a label.
  FLAG_IN_USE: "groups.errorFlagInUse",
  MEMBER_ALREADY_EXISTS: "groups.errorMemberExists",
  // W2.39 (`BA-groups-04`): an inactive, directory-deactivated or anonymized
  // account cannot receive membership, because a group is a latent permission
  // grant that would activate on reactivation.
  USER_NOT_ELIGIBLE: "groups.errorMemberIneligible",
  MEMBER_NOT_FOUND: "groups.errorMemberMissing",
};

export function mapGroupsError(error: unknown): GroupsErrorKey {
  return mapDomainApiError<GroupsErrorKey>(error, {
    fallback: "groups.errorGeneric",
    codes: codeKeys,
    statuses: {
      401: "groups.errorUnauthorized",
      403: "groups.errorForbidden",
      404: "groups.errorNotFound",
      // W2.12: a refused delete now lists its dependencies; the generic 409 text
      // no longer claims the group is the sole fallback.
      409: "groups.errorDependencies",
      400: "groups.errorValidation",
      422: "groups.errorValidation",
    },
  });
}
