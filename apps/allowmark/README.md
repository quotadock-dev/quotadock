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

```sh
npm run build
npx playwright install chromium webkit
npx playwright test --browser=chromium --grep-invert beta
npx playwright test --browser=webkit --grep-invert beta
```

Those browser tests use disposable/mock API fixtures. The additional beta tests
require the existing isolated HTTPS/PostgreSQL harness and synthetic provider
transport. Setting `BETA_TEST_ORIGIN` alone does not create that harness; it must
not point to the live service. The private Linux VM orchestration is intentionally
not embedded as a public deploy script.

Backend source, SQL and pinned Python dependencies are retained in `server` for
review and integration. This UI branch does not alter API/session contracts or
provide a new deployment path. Database migrations, production configuration and
service changes require a separate reviewed operation.

The repository's MIT license applies. Font/icon licenses are preserved in
`web/public/THIRD_PARTY_NOTICES.md` and adjacent license files. No operational
credentials, database exports or private design captures are included.
