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

## Contract decisions and tracked follow-ups

Stage 1 preserves existing behavior for original TODOs 1, 4, 5 and 7. These are
documentation decisions, not authentication changes or new runtime acceptance.
Original identifiers remain below so all seven handoff questions stay traceable.

| Original TODO | Disposition | Current contract or remaining decision |
| --- | --- | --- |
| 1 — Username rules | Resolved by preservation | The server checks 3–32 input characters, lowercases the name, then requires the ASCII pattern `[a-z0-9][a-z0-9_.-]{2,31}`. The first character is a letter or digit; dots, underscores and hyphens are allowed afterward. Canonical names are lowercase; ASCII case variants do not create distinct accounts. |
| 2 — Session after future signup | Deferred to [#12](https://github.com/quotadock-dev/quotadock/issues/12) | Decide the future consumer signup session and recovery-code acknowledgement flow before opening it. The preserved backend registration API currently issues a session and recovery codes; V2 consumer signup remains closed. |
| 3 — Consent copy and required/optional choices | Deferred to [#12](https://github.com/quotadock-dev/quotadock/issues/12) | Confirm effective legal text and required/optional choices before consumer signup opens. Existing Terms, age 19+, manual-report storage and processing checks remain required. They do not grant automatic collection or provider-key custody permission. |
| 4 — Password recovery codes | Resolved by preservation | Generate ten 32-character URL-safe codes. Plaintext is displayed once, only hashes are stored, and each code is single-use. Regeneration invalidates all previous password recovery codes and displays a new set. Password and MFA recovery codes are separate grants. |
| 5 — Reset aftermath | Resolved by preservation | A successful password reset consumes only the submitted password recovery code; other unused password recovery codes remain. It changes the password/credential generation and revokes existing sessions, CLI upload connections and collector credentials through the existing security revocation path. It clears browser cookies and does not sign in automatically or bypass MFA. Reconnecting affected clients requires fresh authorization. |
| 6 — Rate-limit/lockout messaging | Deferred to [#13](https://github.com/quotadock-dev/quotadock/issues/13) | Existing budgets and HTTP 429 remain. V2 currently displays a generic request-failure message. Improve the distinction without exposing account existence or inventing a lockout duration or guaranteed retry time. |
| 7 — Recovery step-one verification | Resolved by preservation | Step one checks username/code presence locally, not code validity. Only final submission performs the existing `POST /v2/web/auth/recover` request. Completion requires a validated success response. No early-verification endpoint or success claim is added. |

Source of truth: server [`username`, registration, recovery and regeneration](../server/python/quotadock/web.py),
[`Security.revoke`](../server/python/quotadock/security.py), and the consumer
[`Account`](src/Account.tsx) forms and recovery-code display. The closed consumer
screen is not a server-wide signup gate: the existing `/api-account` presentation
and backend readiness checks are unchanged. Review every entry point before any
future registration opening.

The unresolved items above are tracked work, not promises of enabled signup or
approved legal policy. Supplied prices/capacities are proposals, not available
paid subscriptions. Provider branding remains subject to brand-guideline review.

## Validation

Build with the pinned package lock, then run the existing Playwright suite in
an isolated disposable environment. `BETA_TEST_ORIGIN` enables integration tests
and must point only to the disposable HTTPS/PostgreSQL fixture, never production.
They exercise real authentication/storage, MFA, reset, cancellation and tenant
boundaries; provider transport uses synthetic fixtures, not real accounts.
Screenshot inspection is required in addition to assertions for visual fidelity.

The root workflow does not run this hosted application's checks. Public hosted
CI and a reproducible disposable HTTPS/PostgreSQL harness are tracked in
[#14](https://github.com/quotadock-dev/quotadock/issues/14); neither is implemented
by this documentation change. See [the application README](../README.md) for
current public commands, browser prerequisites and explicit coverage boundaries.
Physical Apple-device and distribution acceptance remains in
[#3](https://github.com/quotadock-dev/quotadock/issues/3).

This document describes scope and checks, not a claim that a particular run
passed. Consult the branch's verification evidence for actual run results.
