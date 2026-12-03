# Allowmark · Design V2

The supplied `allowmark-design-v2/HANDOFF.md` and its 1440px/390px captures
define the introduction, consumer sign-in, closed signup and password-recovery
screens. The existing React 19/Astryx stack, routes, backend endpoints, session
handling, MFA, signed-in dashboard and payments are retained. No production
deployment or public registration opening is part of this change.

## Screens and behavior

- `/`: five introduction sections, clearly labeled synthetic readings, solid
  interpolated gauges, separate zero/unknown/stale/reset-unknown states,
  manual-import instructions, proposed prices without checkout and local
  Korean/English selection. Reduced motion or missing IntersectionObserver
  shows final readings immediately. Noto Sans KR is served locally under OFL.
- `/app` and the existing `/account` alias: username/password sign-in; inline
  errors, password visibility, a focused generic server error and pending state.
  A successful MFA challenge continues through the existing MFA interface.
- `/app?mode=register`: closed-signup notice, even if backend registration
  readiness is enabled. The future four-step signup is deliberately not exposed.
- `/app?mode=recover`: username/code presence check, then a new-password step.
  Only final submission calls the existing recovery endpoint. Successful reset
  does not log in; the user returns to sign-in explicitly.
- `/api-account`, public notices, administration and signed-in screens keep
  their existing UI and contracts. V2 styling is scoped to `.v2`.

## Contract TODOs — not product promises

- TODO: Confirm username length, allowed characters and case sensitivity.
- TODO: Confirm whether future signup automatically signs in.
- TODO: Confirm exact consent copy and required/optional separation.
- TODO: Confirm recovery-code format, count, redisplay and single-use policy.
- TODO: Confirm existing-session and recovery-code handling after reset.
- TODO: Confirm rate-limit/lockout messaging; do not invent retry guarantees.
- TODO: Confirm whether recovery step one verifies remotely. For now it checks
  presence only, never claims that the code is valid, and preserves the existing
  final `POST /v2/web/auth/recover` request.

Existing backend behavior remains the implementation contract until those
decisions are approved. Supplied prices/capacities are proposals, not available
paid subscriptions. Provider branding remains subject to brand-guideline review.

## Validation

Build with the pinned package lock, then run the existing Playwright suite in
an isolated disposable environment. `BETA_TEST_ORIGIN` enables integration tests
and must point only to the disposable HTTPS/PostgreSQL fixture, never production.
They exercise real authentication/storage, MFA, reset, cancellation and tenant
boundaries; provider transport uses synthetic fixtures, not real accounts.
Screenshot inspection is required in addition to assertions for visual fidelity.

This document describes scope and checks, not a claim that a particular run
passed. Consult the branch's verification evidence for actual run results.
