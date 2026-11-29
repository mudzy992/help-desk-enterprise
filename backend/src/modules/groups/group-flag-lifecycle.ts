import type { PrismaService } from '../../common/prisma/prisma.service';
import {
  terminalChangeStatuses,
  terminalProblemStatuses,
} from './groups.constants';
import { GroupsError } from './groups.error';

/**
 * W2.40 (`BA-groups-05`) — gašenje oznake `isProblemGroup` / `isCabGroup`.
 *
 * Nalaz: `PATCH /groups/:id` je slobodno mijenjao obje oznake. Posljedice nisu
 * kozmetičke, jer oznaka nije opis nego **prekidač modula**:
 *
 *  - `isProblemGroup` je uslov za problem modul (`hasProblemGroup()`), za
 *    dodjelu problema ručno (`problems.service`) i za prijem handoff-a
 *    (`problem-handoff.service`). Gašenje oznake na posljednjoj problem-grupi
 *    isključi modul dok problemi još postoje, a gašenje na grupi koja nosi
 *    otvorene probleme ostavi te probleme bez grupe koja ih smije primiti.
 *  - `isCabGroup` je uslov za modul promjena (`hasCabGroup()` u
 *    `change-access.service.isEnabled()`), za kreiranje promjene sa tom CAB
 *    grupom i za pravo glasa (`isCabMember`). Gašenje oznake na posljednjoj CAB
 *    grupi deaktivira modul promjena, a gašenje na grupi na koju pokazuju
 *    otvorene promjene ostavi glasanje bez grupe.
 *
 * Pravilo je zato **preflight sa impact countom**, isti oblik kao `W2.12` za
 * brisanje: gašenje oznake je dozvoljeno tek kad na grupi više nema aktivnih
 * zapisa te vrste **i** kad postoji druga grupa koja nosi istu oznaku (inače
 * instalacija gubi posljednju grupu i modul se sam gasi).
 *
 * Termin "aktivan" je jedan: `terminalProblemStatuses` / `terminalChangeStatuses`
 * iz `groups.constants` — iste liste koje koristi inventar brisanja, pa se
 * ekran brisanja i ekran oznaka ne mogu razići.
 */
export type GroupLifecycleFlag = 'problem' | 'cab';

export type GroupFlagBlockerKind =
  /** Problemi koji još nisu u terminalnom statusu, a vode se na ovoj grupi. */
  | 'openProblems'
  /** Handoff zahtjevi koji još čekaju odluku ove grupe. */
  | 'pendingHandoffs'
  /** Promjene koje još nisu terminalne, a koriste ovu grupu kao CAB. */
  | 'openChanges'
  /** Ovo je jedina problem-grupa u instalaciji (`count` = 1). */
  | 'lastProblemGroup'
  /** Ovo je jedina CAB grupa u instalaciji (`count` = 1). */
  | 'lastCabGroup';

export type GroupFlagBlocker = {
  readonly kind: GroupFlagBlockerKind;
  readonly count: number;
};

/**
 * Svi brojevi na jednom mjestu, tako da je odluka testabilna bez baze.
 * `problemGroups`/`cabGroups` uključuju **ovu** grupu.
 */
export type GroupFlagCounts = {
  readonly openProblems: number;
  readonly pendingHandoffs: number;
  readonly openChanges: number;
  readonly problemGroups: number;
  readonly cabGroups: number;
};

/**
 * Čista odluka: koji blokatori stoje za gašenje date oznake.
 *
 * Redoslijed je stabilan i namjeran — prvo konkretan posao koji operater mora
 * premjestiti (problemi, handoff-i, promjene), pa onda „ovo je posljednja grupa“.
 * Tako poruka uvijek počinje poslom, a ne posljedicom.
 */
export function groupFlagBlockers(
  flag: GroupLifecycleFlag,
  counts: GroupFlagCounts,
): readonly GroupFlagBlocker[] {
  const blockers: GroupFlagBlocker[] = [];
  if (flag === 'problem') {
    if (counts.openProblems > 0) {
      blockers.push({ kind: 'openProblems', count: counts.openProblems });
    }
    if (counts.pendingHandoffs > 0) {
      blockers.push({ kind: 'pendingHandoffs', count: counts.pendingHandoffs });
    }
    if (counts.problemGroups <= 1) {
      // `count` je broj grupa koje nose oznaku poslije provjere, pa 1 znači
      // „ova je posljednja“ i UI može reći koliko ih je ostalo bez nagađanja.
      blockers.push({ kind: 'lastProblemGroup', count: Math.max(counts.problemGroups, 0) });
    }
    return blockers;
  }
  if (counts.openChanges > 0) {
    blockers.push({ kind: 'openChanges', count: counts.openChanges });
  }
  if (counts.cabGroups <= 1) {
    blockers.push({ kind: 'lastCabGroup', count: Math.max(counts.cabGroups, 0) });
  }
  return blockers;
}

/**
 * Broji samo ono što data oznaka traži. Namjerno dvije odvojene grane: CAB
 * provjera ne smije plaćati problem upite i obrnuto, jer je gašenje oznake rijedak
 * ali je PATCH grupe čest.
 */
export async function collectGroupFlagCounts(
  client: PrismaService,
  input: { readonly groupId: string; readonly flag: GroupLifecycleFlag },
): Promise<GroupFlagCounts> {
  const empty: GroupFlagCounts = {
    openProblems: 0,
    pendingHandoffs: 0,
    openChanges: 0,
    problemGroups: 0,
    cabGroups: 0,
  };
  if (input.flag === 'problem') {
    const [openProblems, pendingHandoffs, problemGroups] = await Promise.all([
      client.problem.count({
        where: {
          groupId: input.groupId,
          status: { notIn: [...terminalProblemStatuses] },
        },
      }),
      client.problemHandoff.count({
        where: { toGroupId: input.groupId, status: 'PENDING' },
      }),
      client.group.count({ where: { isProblemGroup: true } }),
    ]);
    return { ...empty, openProblems, pendingHandoffs, problemGroups };
  }
  const [openChanges, cabGroups] = await Promise.all([
    client.changeRequest.count({
      where: {
        cabGroupId: input.groupId,
        status: { notIn: [...terminalChangeStatuses] },
      },
    }),
    client.group.count({ where: { isCabGroup: true } }),
  ]);
  return { ...empty, openChanges, cabGroups };
}

/**
 * Preflight unutar transakcije: baca `FLAG_IN_USE` sa listom blokatora i
 * `details.flag`, pa klijent dobija stabilan **409** umjesto pretpostavke da je
 * gašenje oznake bezopasno.
 *
 * Poziva se pod `withGroupFlagLock` za datu grupu, inače je brojanje samo još
 * jedno čitanje koje drugi pisac može poništiti.
 */
export async function assertGroupFlagCanBeCleared(
  client: PrismaService,
  input: { readonly groupId: string; readonly flag: GroupLifecycleFlag },
): Promise<void> {
  const counts = await collectGroupFlagCounts(client, input);
  const blockers = groupFlagBlockers(input.flag, counts);
  if (blockers.length > 0) {
    throw new GroupsError('FLAG_IN_USE', 'FLAG_IN_USE', blockers, { flag: input.flag });
  }
}
