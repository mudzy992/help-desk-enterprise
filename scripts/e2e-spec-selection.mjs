/*
  Which browser specs a pull request has to run.

  Until 2026-11-27 the PR gate always ran the same six files (`01,02,03,15,22,54`)
  no matter what changed: 12 runs and ~2 h of browser time across W2.29–W2.34,
  while every one of those packages touched RBAC code that none of the six specs
  exercises (`38-users-groups-rbac` was never in the set).

  This module maps a changed file to the specs that can actually observe it.

  W2.56a (2026-12-01) corrected a claim this file used to make: "an unknown change
  can only cost time, never coverage". That was false, and measurably so — the map
  covered 13 of the 61 spec files, so 30 of 41 backend modules fell back to
  `01,02,03,15,22,54,63`, which for `security` and `sla` contains **no spec that
  touches the module at all**. Seventeen already-closed packages (W2.23–24,
  W2.44–53 and W2.56) ran a browser gate that could not observe them.

  The rules now cover every module that has a browser spec, and the modules that do
  not are listed in `moduleRuleExemptions` with a reason. `e2e-spec-selection.test.mjs`
  compares both lists against `docs/backend/backend-wiring-manifest.json`, so a new
  backend module cannot silently join the fallback again.

  The remaining rules:

  * a file that matches no rule — or a run that would need more than
    `maxMappedSpecs` files — falls back to the full smoke set; the fallback is a
    floor for *unrecognised* paths, not a substitute for the map;
  * `e2e/tests/<number>-*.spec.ts` selects exactly that spec, so editing a spec
    always runs it;
  * documentation selects nothing, because the caller only asks for specs when
    the diff contains code.
*/
import { readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The PR smoke set used before path mapping existed; still the safe fallback. */
export const defaultSmokeSpecs = Object.freeze(['01', '02', '03', '15', '22', '54']);

/** More than this many mapped files is wider than the fallback, so the fallback is used. */
export const maxMappedSpecs = 4;

/*
  W2.38: spekovi koji se **uvijek** voze, i kada se odabere fallback.

  `W2.37c` je popravio brisanje grupe i izmjenu OU, a `63-groups-ou-lifecycle`
  je jedini spek koji ta dva puta tvrdi **uspjehom**. Dok je fallback bio čist
  smoke set (`01,02,03,15,22,54`), široka izmjena (refaktor, ili čak izmjena
  `.github/workflows/ci.yml`) vraćala je gate na šest spekova koji ne diraju ni
  brisanje grupe ni izmjenu OU — pa je popravka ponovo mogla proći neprovjerena.
  Set je namjerno minimalan: cijena je jedan spek više u fallback prolazu.
*/
export const alwaysRunSpecs = Object.freeze(['63']);

const fallbackSpecs = Object.freeze(
  [...new Set([...defaultSmokeSpecs, ...alwaysRunSpecs])].sort((left, right) =>
    left.localeCompare(right),
  ),
);

const docsPattern = /^(docs\/|\.cursor\/|perf\/results\/|backend\/content\/)|^\.github\/workflows\/ci\.yml$|\.md$/;

/*
  Ordered: the first matching rule wins, so `tickets/approvals/` must come before
  `tickets/`.
*/
const rules = [
  { name: 'rbac', match: /^backend\/src\/modules\/rbac\//, specs: ['38', '01'] },
  { name: 'authorization', match: /^backend\/src\/modules\/authorization\//, specs: ['38', '01'] },
  { name: 'principal-context', match: /^backend\/src\/common\/principal-context\//, specs: ['38', '01'] },
  { name: 'ticket-approvals', match: /^backend\/src\/modules\/tickets\/approvals\//, specs: ['03'] },
  { name: 'tickets', match: /^backend\/src\/modules\/tickets\//, specs: ['01', '02', '15'] },
  { name: 'routing', match: /^backend\/src\/modules\/routing\//, specs: ['02'] },
  { name: 'notifications', match: /^backend\/src\/modules\/notifications\//, specs: ['36', '04'] },
  { name: 'authentication', match: /^backend\/src\/modules\/authentication\//, specs: ['37', '39'] },
  // W1.16/W9.9: policy, health ingress and API Node HTTP resource-budget changes run the security/login flow smoke.
  { name: 'global-http-policy', match: /^backend\/src\/common\/global-http-policy\//, specs: ['47'] },
  {
    name: 'e2e-login-rate-limit-backoff',
    match: /^e2e\/(?:helpers\/login-with-backoff\.ts|unit\/login-with-backoff\.spec\.ts)$/,
    specs: ['43', '64'],
  },
  {
    name: 'api-client-origin-override',
    match: /^e2e\/helpers\/api-client\.ts$/,
    specs: ['64'],
  },
  {
    name: 'recent-request-log-bootstrap',
    match: /^(?:backend\/src\/main\.ts|backend\/src\/common\/request-context\/recent-request-log\.(?:buffer|store|types)(?:\.spec|\.integration\.spec)?\.ts)$/,
    specs: ['47', '64'],
  },
  {
    name: 'recent-request-log-persistence-contract',
    match: /^(?:backend\/prisma\/(?:schema\/ops\.prisma|migrations\/20280119120000_w120_recent_request_log(?:\/migration\.sql|\/)?)|backend\/scripts\/migration-timestamps(?:\.test)?\.mjs|backend\/src\/common\/(?:database\/database-runtime-contract(?:\.spec)?\.ts|request-context\/request-context\.logger\.ts)|ops\/migrations\/(?:order|timeline-baseline)\.json)$/,
    specs: ['64'],
  },
  { name: 'global-http-ingress-bootstrap', match: /^backend\/src\/(?:main\.ts|main-shutdown-hooks\.spec\.ts|common\/cors\/.*|common\/request-context\/http-server-resource-budget(?:\.spec)?\.ts)$/, specs: ['47'] },
  {
    name: 'support-bundle-export',
    match: /^backend\/src\/modules\/observability\//,
    specs: ['64'],
  },
  // W1.16/W9.9: deployment/runtime validation, container contract, perf-smoke config and integration/wiring guards belong to this ingress contract.
  {
    name: 'global-http-deployment-contract',
    match: /^(?:\.env\.example|\.github\/workflows\/perf-smoke\.yml|perf\/(?:config\.js|lib\/(?:http-helpers|metrics|scenarios)\.js|report\.js|smoke\.js|validate\.js)|backend\/\.env\.example|backend\/package(?:-lock)?\.json|backend\/src\/common\/config\/validate-runtime-environment(?:\.spec)?\.ts|backend\/scripts\/(?:check-backend-wiring(?:\.test)?|check-container-contract(?:\.test)?|global-http-provider-fixtures|run-isolated-integration(?:\.test)?)\.mjs|docker-compose\.yml|ops\/redis-acl\.line|scripts\/e2e-spec-selection(?:\.test)?\.mjs)$/,
    specs: ['47'],
  },
  { name: 'announcements', match: /^backend\/src\/modules\/announcements\//, specs: ['45'] },
  /*
    W2.37d: grupe, organizacione jedinice i directory-sync nisu imali nijedno
    pravilo, pa je promjena u njima izvršavala fallback smoke set — koji ne dira
    ni brisanje grupe ni izmjenu OU. `63-groups-ou-lifecycle` je spec koji ih
    pokriva i tvrdi **uspjeh**, a `38` je postojeći RBAC/tree spec.
  */
  { name: 'groups', match: /^backend\/src\/modules\/groups\//, specs: ['63', '38'] },
  {
    name: 'organizational-units',
    match: /^backend\/src\/modules\/organizational-units\//,
    specs: ['63', '38'],
  },
  { name: 'directory-sync', match: /^backend\/src\/modules\/directory-sync\//, specs: ['63'] },
  {
    name: 'frontend-organizational-units',
    match: /^frontend\/src\/(components\/organizational-units\/|lib\/directory\/|pages\/organizational-units-page\.)/,
    specs: ['63', '38'],
  },
  /*
    `audit-log` je cross-cutting: svaki write u sistemu prolazi kroz politiku
    zapisa, pa promjena registra može oboriti brisanje grupe ili izmjenu OU bez
    ijedne izmjene u tim modulima. Zato ovdje ide širi set (unutar `maxMappedSpecs`).
  */
  { name: 'audit-log', match: /^backend\/src\/modules\/audit-log\//, specs: ['01', '63', '38'] },
  { name: 'frontend-rbac', match: /^frontend\/src\/components\/rbac\//, specs: ['38'] },
  {
    name: 'frontend-shell',
    match: /^(frontend\/src\/layouts\/|frontend\/src\/components\/layout\/)/,
    specs: ['54', '22'],
  },
  { name: 'frontend-a11y', match: /^frontend\/src\/components\/a11y\//, specs: ['22'] },
  {
    name: 'frontend-dashboard',
    match: /^(frontend\/src\/components\/dashboard\/|frontend\/src\/pages\/dashboard-page\.)/,
    specs: ['54'],
  },
  /*
    W2.56a: the rest of the fleet. Each pair was measured, not guessed: the spec is
    the one whose code actually calls the module's routes (`e2e/tests/*.spec.ts`
    literals), and the `maxMappedSpecs` ceiling keeps every pair at four or fewer so
    a single module never falls back on its own.
  */
  { name: 'users', match: /^backend\/src\/modules\/users\//, specs: ['38', '41'] },
  { name: 'security', match: /^backend\/src\/modules\/security\//, specs: ['37', '47'] },
  { name: 'reports', match: /^backend\/src\/modules\/reports\//, specs: ['12', '17', '18', '55'] },
  { name: 'sla', match: /^backend\/src\/modules\/sla\//, specs: ['07', '42', '50'] },
  { name: 'problems', match: /^backend\/src\/modules\/problems\//, specs: ['29', '30'] },
  { name: 'changes', match: /^backend\/src\/modules\/changes\//, specs: ['31', '32'] },
  { name: 'assets', match: /^backend\/src\/modules\/assets\//, specs: ['23', '24', '28'] },
  { name: 'privacy', match: /^backend\/src\/modules\/privacy\//, specs: ['20', '43'] },
  { name: 'status-page', match: /^backend\/src\/modules\/status-page\//, specs: ['21'] },
  { name: 'on-call', match: /^backend\/src\/modules\/on-call\//, specs: ['44'] },
  { name: 'knowledge-base', match: /^backend\/src\/modules\/knowledge-base\//, specs: ['34'] },
  { name: 'search', match: /^backend\/src\/modules\/search\//, specs: ['60'] },
  { name: 'templates', match: /^backend\/src\/modules\/templates\//, specs: ['16'] },
  { name: 'service-catalog', match: /^backend\/src\/modules\/service-catalog\//, specs: ['42', '01'] },
  { name: 'service-onboarding', match: /^backend\/src\/modules\/service-onboarding\//, specs: ['42'] },
  { name: 'settings', match: /^backend\/src\/modules\/settings\//, specs: ['42', '43'] },
  // This guard controls when spec 09 may run, so changes to its deployment gate
  // also require the same SHA-verified config-ops E2E on the master push.
  {
    name: 'config-versioning-e2e-gate',
    match: /^scripts\/check-workflows-yaml\.test\.mjs$/,
    specs: ['09'],
  },
  { name: 'config-versioning', match: /^backend\/src\/modules\/config-versioning\//, specs: ['09'] },
  { name: 'ops-health', match: /^backend\/src\/modules\/ops-health\//, specs: ['35'] },
  { name: 'teams', match: /^backend\/src\/modules\/teams\//, specs: ['33'] },
  { name: 'integration-queue', match: /^backend\/src\/modules\/integration-queue\//, specs: ['57'] },
  { name: 'docs', match: /^backend\/src\/modules\/docs\//, specs: ['49'] },
];

/*
  Modules with routes but no browser spec to point at, with the reason. Every entry
  is checked by `e2e-spec-selection.test.mjs`: the directory must exist, it must have
  routes in the wiring manifest, and no rule may cover it (a stale exemption is a lie
  that hides a real mapping).

  `kind` is what the reader needs to act on:
  * `separate-job` — the browser coverage exists, in a workflow job this selector
    does not drive (install wizard, 51/52/53);
  * `infra` — no user-facing flow exists to observe (liveness probe, ops tool);
  * `separate-surface` — the surface is not a web page (browser extension);
  * `inactive-spec` — a spec exists but skips itself without an external fixture;
  * `no-spec-yet` — a real gap: routes with no browser proof at all.
*/
export const moduleRuleExemptions = Object.freeze([
  {
    module: 'install',
    kind: 'separate-job',
    reason:
      'specs 51/52/53 walk the install wizard and run in `e2e-install-wizard`; the shared job refuses them on purpose',
  },
  {
    module: 'setup-checklist',
    kind: 'separate-job',
    reason: 'only the wizard specs (51/53) touch `/setup-checklist`, i.e. the install job',
  },
  {
    module: 'health',
    kind: 'infra',
    reason: '`/health*` is the liveness probe: Preflight and the post-merge deploy gate call it, no browser does',
  },
  {
    module: 'edge-extension',
    kind: 'separate-surface',
    reason: 'the browser extension talks to these routes; there is no web spec for the extension',
  },
  {
    module: 'branding',
    kind: 'covered-indirectly',
    reason: '`/branding` is read by the shell; specs 16 and 54 assert the rendered result, not the route',
  },
  {
    module: 'inbound-email',
    kind: 'inactive-spec',
    reason: 'spec 58 exists but skips itself without `E2E_VAL6_INBOUND=1` and a disposable mailbox',
  },
  {
    module: 'policy-packs',
    kind: 'no-spec-yet',
    reason: '5 routes (`/policy-packs*`) with no browser or API spec — tracked backlog, not a silent exemption',
  },
]);

const specFilePattern = /^e2e\/tests\/(\d{2})-[^/]*\.spec\.ts$/;

function normalize(file) {
  return file.replace(/^\.\//, '').replace(/\\/g, '/');
}

/** Every spec number the rules can select (the guard test checks that each of them exists). */
export function mappedSpecNumbers() {
  const numbers = new Set();
  for (const rule of rules) for (const spec of rule.specs) numbers.add(spec);
  return numbers;
}

/** Every spec number that actually exists under `e2e/tests` (the guard test uses this too). */
export function existingSpecNumbers(rootDirectory) {
  const testsDirectory = path.join(rootDirectory, 'e2e', 'tests');
  const numbers = new Set();
  for (const entry of readdirSync(testsDirectory)) {
    const match = /^(\d{2})-[^/]*\.spec\.ts$/.exec(entry);
    if (match !== null) numbers.add(match[1]);
  }
  return numbers;
}

/**
 * Spec numbers for the given changed files.
 *
 * `files` is the list of paths the diff touched (repo-relative). Documents are
 * ignored: the caller runs the browser only when code changed.
 */
export function selectE2eSpecs(files) {
  const mapped = new Set();
  const reasons = [];
  let unmatchedCode = false;

  for (const raw of files) {
    const file = normalize(raw);
    if (file === '' || docsPattern.test(file)) continue;
    const specFile = specFilePattern.exec(file);
    if (specFile !== null) {
      mapped.add(specFile[1]);
      reasons.push(`e2e/tests/${specFile[1]}`);
      continue;
    }
    const rule = rules.find((candidate) => candidate.match.test(file));
    if (rule === undefined) {
      unmatchedCode = true;
      reasons.push(`unmatched:${file}`);
      continue;
    }
    for (const spec of rule.specs) mapped.add(spec);
    reasons.push(rule.name);
  }

  if (unmatchedCode) {
    const unmatched = files
      .map(normalize)
      .filter((file) => file !== '' && !docsPattern.test(file) && specFilePattern.exec(file) === null)
      .filter((file) => !rules.some((candidate) => candidate.match.test(file)));
    const shown = unmatched.slice(0, 3).join(', ');
    const more = unmatched.length > 3 ? ` +${unmatched.length - 3} more` : '';
    return {
      specs: [...fallbackSpecs],
      fallback: true,
      reason: `unmatched code path → fallback set (${shown}${more})`,
    };
  }
  const uniqueReasons = [...new Set(reasons)].join(', ');
  if (mapped.size === 0) {
    return {
      specs: [...fallbackSpecs],
      fallback: true,
      reason: 'no mapped spec for this diff → fallback set',
    };
  }
  if (mapped.size > maxMappedSpecs) {
    return {
      specs: [...fallbackSpecs],
      fallback: true,
      reason: `${mapped.size} mapped specs (> ${maxMappedSpecs}) → fallback set`,
    };
  }
  return {
    specs: [...mapped].sort((left, right) => left.localeCompare(right)),
    fallback: false,
    reason: `mapped by ${uniqueReasons}`,
  };
}

function main(argv) {
  const file = argv[2];
  if (file === undefined) {
    process.stderr.write('usage: node scripts/e2e-spec-selection.mjs <changed-files.txt>\n');
    return 2;
  }
  const files = readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const selection = selectE2eSpecs(files);
  process.stdout.write(`specs=${selection.specs.join(',')}\n`);
  process.stdout.write(`fallback=${selection.fallback ? 'true' : 'false'}\n`);
  process.stdout.write(`reason=${selection.reason}\n`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv));
}
