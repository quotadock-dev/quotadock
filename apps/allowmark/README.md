# Allowmark web account application

This directory preserves the existing hosted web-account application separately
from the repository's local bridge UI in `/web` and native clients in `/apple`.
It uses React 19, Astryx and Vite, with the existing Python/PostgreSQL backend.
The initial import is a baseline commit; the next commit contains the Design V2
screen changes so reviewers can distinguish the redesign from pre-existing code.

## Local development

Use Node 22 or newer and the committed lockfile in `web`:

```sh
cd apps/allowmark/web
npm ci --ignore-scripts
npm run dev
```

The introduction is standalone. Account screens use same-origin `/v2/web/`
endpoints; without the backend they report unavailability, not a fake session.
Never connect browser tests to production or use real accounts as fixtures.

## Public browser checks

From `apps/allowmark/web`, use a clean disposable environment with Node 22+,
the committed lockfile and Playwright's OS/browser dependencies. For the default
local preview below, leave `WEB_TEST_ORIGIN` and `BETA_TEST_ORIGIN` unset. Do not
inherit live origins or credentials from your normal shell.

```sh
npm run build
npx playwright install --with-deps chromium webkit
npx playwright test --browser=chromium --grep-invert beta
npx playwright test --browser=webkit --grep-invert beta
```

`npm run build` includes TypeScript checking. The existing Playwright config
starts the built preview on loopback port 4320 and uses one worker. It has no
named projects, so use `--browser`, not `--project`. The browser commands above
exclude the beta suites; a UI-fixture pass is not backend acceptance.
The hosted `npm test` command builds and runs Playwright's default browser, not
a Chromium/WebKit matrix; missing beta prerequisites still produce skips.

**Browser prerequisite:** the current shared `launchOptions.executablePath`
uses `CHROME_PATH`, or `/usr/bin/google-chrome` when present, regardless of the
selected browser. For stock Chromium/WebKit runs, leave `CHROME_PATH` unset and
use an environment without `/usr/bin/google-chrome`. Do not label a WebKit run
as passed if it used a Chrome executable. Per-browser configuration is part of
the follow-up below; no config is changed by this documentation update.

Installing OS dependencies can require elevated permissions and network access.
Prepare them in a disposable runner; then execute candidate code with only
loopback/fixture access, allowlisted environment, read-only inputs, scratch-only
writes and finite CPU/memory/PID/time bounds. Do not run the tests in a privileged
or production-connected shell just because dependency setup requires privilege.

## Integration and CI coverage boundaries

| Check | What it exercises | What it does not establish |
| --- | --- | --- |
| Hosted build and non-beta Playwright suites above | `apps/allowmark/web` and disposable/mock API UI contracts | Real backend persistence, provider login, physical Apple devices or production |
| Hosted `beta.spec.ts`, `cli-beta.spec.ts`, `admin-beta.spec.ts` | Account, companion and administrator flows through a disposable HTTPS/PostgreSQL backend and synthetic provider transport | Real provider authentication/measurement or production readiness |
| Root `.github/workflows/ci.yml` | Separate root bridge/browser/skill, portable storage, iPhone/Watch and preview jobs | Hosted application build, browser suites or HTTPS/PostgreSQL integration |

The beta suites require more than an origin variable: disposable schema/state,
reviewed fixture endpoints and clock controls, synthetic provider transport,
trusted TLS and the fixture subprocess environment expected by those tests.
Setting `BETA_TEST_ORIGIN` alone does not create that harness; it must never point
to the live service. Without the required origin those suites explicitly skip;
that is **not executed**, not a successful integration check.
The future runner must deliberately configure both `WEB_TEST_ORIGIN` (suppresses
the local preview server) and `BETA_TEST_ORIGIN` (beta requests), ordinarily to
the same disposable origin. Existing cases require `https://localhost` and
runner-owned `/_fixture/` endpoints; the companion beta also expects `/scratch`,
`/scratch/home` and the trusted Node CA file `/scratch/ca.crt`. An arbitrary HTTPS
server is not a replacement for those prerequisites.

The prior isolated Linux integration run used private orchestration. A clean
checkout does not yet provide a public reproducible integration harness or a
hosted CI job. Both are tracked in
[#14](https://github.com/quotadock-dev/quotadock/issues/14). Existing green root CI
and historical local integration evidence must be reported separately; this
documentation change neither adds CI coverage nor reruns hosted runtime tests.
The hosted downloadable tools also have no dedicated public Node test entry
point; root bridge-copy tests do not test those hosted files. Database-dependent
Python tests need a disposable local `QUOTADOCK_TEST_DATABASE_URL` and can skip
without it. These public-coverage gaps are included in #14, not counted as passes.

See [Design V2 decisions](web/DESIGN_V2.md) for all seven original handoff items:
1/4/5/7 preserve existing behavior; signup/session/consent decisions remain in
[#12](https://github.com/quotadock-dev/quotadock/issues/12), rate-limit messaging in
[#13](https://github.com/quotadock-dev/quotadock/issues/13), and physical Apple-device
release gates in [#3](https://github.com/quotadock-dev/quotadock/issues/3).

Backend source, SQL and pinned Python dependencies are retained in `server` for
review and integration. This UI branch does not alter API/session contracts or
provide a new deployment path. Database migrations, production configuration and
service changes require a separate reviewed operation.

The repository's MIT license applies. Font/icon licenses are preserved in
`web/public/THIRD_PARTY_NOTICES.md` and adjacent license files. No operational
credentials, database exports or private design captures are included.
