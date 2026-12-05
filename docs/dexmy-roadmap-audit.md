# Dexmy package roadmap audit and implementation status

Audit date: 2026-11-29. Updated after PR #119 merged and deployed, and after production migration 008 was applied and verified. The exact 229-task source roadmap was supplied separately in the user's Library as `Pasted text(5).txt`; it is not stored in the repository. This audit maps implementation status to its 14 phases and numbered task ranges (1–229), rather than treating the roadmap as an unspecified summary.
Audit date: 2026-12-02. Audited `origin/main` at `59daf01` (the merge containing PR #118). The exact 229-task source roadmap was supplied separately in the user's Library as `Pasted text(5).txt`; it is not stored in the repository. This audit maps implementation status to its 14 phases and numbered task ranges (1–229), rather than treating the roadmap as an unspecified summary.

## Current architecture and compatibility decisions

- Production `dexmy` serves the FastAPI app from `/backend`; Railway starts `uvicorn app.main:app` directly and does not run migrations on startup. Browser auth uses HttpOnly access/refresh cookies; cookie-authenticated mutations validate CSRF and the exact allowed Origin. Public catalogue endpoints are unauthenticated.
- PostgreSQL/SQLAlchemy models hold `PackagePlan`, `Payment`, `StudentPackage`, and `PackageCreditLedger`. `package_plan_subjects` is the existing optional allow-list. PR #118's booking-time entitlement selection and debit validation remain the authority for booking; package schedules and teacher assignment remain on their existing paths.
- Package checkout already snapshots the plan class count and total into one `Payment`, validates plan currency and selected subject, signs/verifies provider events, checks provider amount/currency, and locks payment activation. It supports Razorpay/INR and Stripe/USD only. Selected subject was validated but not saved, so it could not scope a later entitlement. This change saves it for new purchases and keeps the columns nullable so legacy purchases retain their existing plan-subject behavior.
- `PackagePlan.price` is the configured per-class amount; `Payment.amount` is the persisted checkout total. Existing `backend/sql_migrations/002_package_pricing.sql` specifies INR rates of ₹2,000/₹1,950/₹1,900/₹1,850 for 25/50/75/100 classes and USD rates of $20/$19.50/$19/$18.50. For example, 25 INR classes total ₹50,000. No 25% discount is present in this configuration, so none is added. No FX rates or GBP/EUR provider capability are present, so no conversion or unsupported currency is invented.
- Invoices are generated from a single `Payment` on demand; class reminders already use Resend/SMTP. The app has no purchase-email outbox, no board/exam catalogue, and no consolidated order/payment model. PR #119 adds a browser-persisted package cart, but it does not claim cross-device server-side cart persistence.
- Protected Meet recording, class-record submission, classroom, booking completion, and background reminder paths were not changed. The existing account-specific package display branches in `StudentDashboard.jsx` and the historical unlimited-package migration remain flagged for data-owner reconciliation; changing those without reconciling existing real entitlements could alter balances.

## Phase status

| Phase | Status in this change | Remaining / blocker |
|---|---|---|
| 0 — Architecture audit | Audited auth, DB, bookings/teacher assignment, package checkout, providers/webhooks, invoice, email, admin, brand assets, and deployment/migration behavior. | The original 229-task checklist itself was not present in the repository or task attachments. |
| 1 — Data model | Added nullable subject snapshots to payments and student entitlements, with restrictive subject FKs and indexes. Added authenticated account-cart and cart-item models plus additive SQL migration 009, and a durable purchase-email outbox model with migration 010. No existing rows are rewritten. | Board/exam/catalogue, consolidated order, email-delivery, and provider-event ledger models remain absent. |
| 2 — Catalogue/pricing | Preserved current plan pricing and server-side total snapshot. Fixed booking price attribution to use the paid amount divided by the purchased class snapshot, falling back to the legacy per-class plan rate. | No shared price engine, custom quantity quote, discount fields, quote expiry, supported FX snapshot, or extra provider currencies. Do not apply 25% without an approved configuration. |
| 3 — Academic catalogue | Existing global subjects and optional package-plan subject associations audited. | No boards/exams or valid board-exam-subject mapping data. Business-reviewed catalog/mappings are needed before seeding; no speculative combinations were seeded. |
| 4 — Persistent cart | Retains the shared browser-persisted guest cart and adds authenticated account cart storage, validated guest-to-account merge, cross-device retrieval, and authoritative server sync for additions, edits, removals, and post-payment cleanup. Server validation enforces active plans, subject eligibility, one supported currency, duplicate prevention, and a 30-item cap. | Multi-board model, quantity editing, server-issued quote snapshots, and consolidated order/payment remain outstanding. Individual package checkout is retained; multi-item payment is explicitly not represented as available. |
| 5 — Public Packages page | Existing public catalogue remains public and retains subject/currency selection. Added Add to cart actions, a live cart count, and a cart review route with current catalogue validation, individual subtotals, total class count, and current-catalogue total. Existing INR/USD only. | No board/exam selection, discounts/savings, or consolidated multi-item payment. The cart clearly discloses that multiple selected packages currently require separate checkouts. |
| 6 — Student dashboard Packages page | The student dashboard reuses the same public Packages component and therefore shares its cart, subject/currency selection, live count, and cart review. | Same academic catalogue and consolidated payment limitations as Phase 5. Existing configured per-class prices remain authoritative; no unapproved 25% discount is added. |
| 7 — Auth-first checkout | Added allow-listed post-auth redirects for student and parent login/signup. Cart checkout preserves a validated cart-line key through login and signup, restores the exact single-package checkout, and removes only that line after confirmed payment. The rest of the cart remains in browser storage; each individual checkout revalidates the live package through the existing backend. Demo booking remains the existing Book a Class flow. | Consolidated checkout and server-side quote validation for all items after login remain outstanding. |
| 8 — Payments | Existing Razorpay INR and Stripe USD checkout, provider signatures, amount/currency checks, and payment-row locking retained. New payment idempotency identity includes the selected subject. | No consolidated multi-item payment, webhook event-ID ledger, FX settlement ledger, or provider-currency capability discovery. Refund workflow is intentionally out of scope: Dexmy's published Privacy Policy states package payments are final and non-refundable, except where a remedy is mandatorily required by applicable law. |
| 9 — Student My Learning Packages | New selected-subject snapshot is copied from a verified payment to its own `StudentPackage`; selection and debit both reject another subject. Itemized balances, progress, purchase date, selected subject, scheduled booking count, and up to 100 recent class records per package are exposed through `/api/v1/payments/packages/entitlements`. A separate **My Learning Packages** student route and linked-parent view display each purchase independently, including completed/scheduled/remaining classes and class-record details. Repeated same-subject purchases remain separate packages. | Board/exam scope and automated reconciliation checks remain outstanding. The Meet recording and credit-deduction workflow was not modified; this is read-only access to existing `ExternalClassRecord` rows. |
| 10 — Invoices | Existing A4 invoice, logo fallback, watermark, persisted amount, and secure owner/linked-parent download retained. Added student/parent and finance-admin download actions. Invoice references now use a stable unique `DEX-<year>-<payment-id>` identifier derived from the immutable payment UUID. | No multi-item line items, discount/tax settings, repeated page headers, or pagination. No unapproved GST or tax is inferred. |
| 11 — Purchase email | Added a durable one-job-per-payment outbox inserted in the same transaction as verified entitlement activation. A background worker sends a branded purchase confirmation with the PDF invoice attached, logs sent/failed/dead status, retries with bounded backoff, and recovers stale sending locks. Payment activation is never reversed by email failure. | Requires additive migration 010, a verified Resend/SMTP sender, and `PURCHASE_EMAILS_ENABLED=true` in Railway. Delivery is disabled by default until configured; provider delivery must be verified in production. |
| 12 — WhatsApp scheduling | Added a purchase-specific dashboard welcome notice while an active finite package has classes not yet scheduled. It builds a prefilled message for multiple packages using the official number already present in Navbar, student name/email, subject, class quantities, and payment reference. The cumulative scheduled count excludes cancelled bookings; the notice disappears once all purchased classes have been scheduled. Opening WhatsApp is explicitly not treated as delivery. | Board/exam details and a true consolidated order ID await the academic catalogue and multi-item order model. Unlimited packages have no finite scheduling threshold and are excluded from automatic notice dismissal. |
| 13 — Admin payments | Existing paginated status-filtered payment listing retained. Added a finance-permission-protected PDF invoice download endpoint for confirmed package payments and a Download PDF action in the admin Payments table. | Email resend, international settlement reconciliation, INR settlement reporting, and financial-modification audit trails remain outstanding. Refund orchestration is intentionally excluded; the checkout now displays the published non-refundable policy and links to /privacy. |
| 14 — Security/tests/operations | HttpOnly cookies, CSRF/Origin validation, purchase ownership, provider amount/signature validation, activation lock, and existing payment/booking tests retained. Added subject persistence, idempotency, balance endpoint, price attribution, scheduled/completed package class detail, finance-admin invoice download, and multi-package WhatsApp message tests. This follow-up also adds the student entitlement API client and dashboard page; the Vercel preview deployment for the latest changes completed successfully. The GitHub Actions workflow passed frontend `npm test` and the production build, including cart storage/editing and post-auth redirect tests. The focused backend package/invoice regression suite also passed on disposable PostgreSQL 16. The cart implementation does not change backend payment or database schemas. | The full 229 acceptance suite is not available. Existing backend fixtures drop/recreate all tables, so tests must use a disposable local database only. Migration 008 was applied additively to production Supabase on 2026-11-29 and verified: both selected_subject_id columns, their indexes, and restrictive subject foreign keys exist. No existing rows were rewritten. PR #119 was already merged/deployed; no additional app deployment is represented by this audit update. |

## Migration and rollout safety

`backend/sql_migrations/008_student_package_subject_scope.sql` is additive and repeatable; the matching Alembic revision is `20261128_student_package_subject_scope`. Existing purchases stay `NULL` and therefore keep current package-plan subject compatibility. Apply and verify the schema change in a disposable/local database first. The production Railway service has no automatic migration step, and application queries will require these columns after this code is deployed. Migration 008 is already applied and verified in production. Do not rerun it unnecessarily. Subsequent migrations still require review and explicit authorization.
| 13 — Admin payments | Existing paginated status-filtered payment listing retained. Finance admins can download paid-package invoices, see purchase-email delivery status, and queue/requeue a purchase confirmation email. Every resend request writes an AdminAuditLog entry. | International settlement reconciliation, INR settlement reporting, and broader financial-modification audit trails remain outstanding. Refund orchestration is intentionally excluded; the checkout displays the published non-refundable policy and links to /privacy. |
| 14 — Security/tests/operations | HttpOnly cookies, CSRF/Origin validation, purchase ownership, provider amount/signature validation, activation lock, and existing payment/booking tests retained. Added subject persistence, idempotency, balance endpoint, price attribution, scheduled/completed package class detail, finance-admin invoice download, and multi-package WhatsApp message tests. This follow-up also adds the student entitlement API client and dashboard page; the Vercel preview deployment for the latest changes completed successfully. The GitHub Actions workflow passed frontend `npm test` and the production build, including cart storage/editing and post-auth redirect tests. The focused backend package/invoice regression suite also passed on disposable PostgreSQL 16. The server-side cart requires additive migration `backend/sql_migrations/009_persistent_package_cart.sql`; the purchase email outbox requires additive migration `backend/sql_migrations/010_purchase_email_outbox.sql`. Neither changes existing payment, entitlement, booking, or class-credit rows. | The full 229 acceptance suite is not available. Existing backend fixtures drop/recreate all tables, so tests must use a disposable local database only. Production migration/deployment was not performed. |

## Migration and rollout safety

`backend/sql_migrations/008_student_package_subject_scope.sql` is additive and repeatable; the matching Alembic revision is `20261128_student_package_subject_scope`. Existing purchases stay `NULL` and therefore keep current package-plan subject compatibility. The account-cart API additionally requires additive `backend/sql_migrations/009_persistent_package_cart.sql`. Apply and verify migrations in a disposable/local database first. The production Railway service has no automatic migration step, and the account-cart API requires migration 009 before deployment. Do not merge/deploy this branch until the required production migrations are approved, applied, and verified. No SQL was run against either Supabase project.

## Verification on 2026-11-28

- Frontend tests and production build passed with the cart changes included; the expanded suite covers cart storage, duplicate/currency guards, item replacement/removal, invalid items, safe post-auth redirects, and cart-line identity preservation. Vite emitted its existing large-chunk advisory.
- Focused package/payment/invoice backend tests: 20 passed on a local disposable PostgreSQL 16 container. The repeatable SQL migration also applied twice successfully to a local schema with the new columns initially absent.
- Full backend suite: 43 passed, 6 failed. I reproduced the same six failures against untouched `origin/main` at `59daf01`: three stale/racy booking-concurrency expectations, two booking lifecycle tests that call routes/methods no longer present, and one package-schedule date expectation. Those booking/scheduling code paths were not changed in this PR. The test fixture's teardown also failed on current main because its raw-SQL `booking_assignment_audits` table was not in ORM metadata; this branch now removes that known test-only table before ORM teardown.
- Migration 008 was applied and verified in production Supabase separately; test suites were not run against production or the shared test project.
- No tests or migrations used production Supabase or the shared test project.


## Follow-up implementation — authenticated account cart

Branch: `roadmap-server-cart-foundation`

- Added `PackageCart` and `PackageCartItem` ORM models.
- Added `GET /api/v1/cart`, `PUT /api/v1/cart/merge`, and `DELETE /api/v1/cart`.
- Cart access is restricted to authenticated students and parents; browser-cookie mutations continue to pass through the existing CSRF/Origin dependency.
- The merge endpoint serializes writes per account, revalidates active package plans and subject compatibility, enforces one supported currency (INR or USD), ignores duplicate lines, and caps the cart at 30 selections.
- Added frontend synchronization from the existing guest/device cart into the account cart when the authenticated user opens the cart page.
- Added backend tests for persistence, idempotent merging, invalid subject rejection, currency conflict preservation, and role authorization.

Verification status: pending GitHub Actions CI on the pull request. This branch is not deployed. The account-cart migration is additive and has not been run in production.


## Follow-up implementation — purchase confirmation outbox

- Enqueue one email-delivery record per verified package payment inside the same database transaction that activates the package.
- Deliver a branded purchase confirmation to the payer with the generated invoice PDF attached.
- Retry transient failures with bounded exponential backoff, cap attempts, record terminal failures, and reclaim stale worker locks.
- Run the worker only when `PURCHASE_EMAILS_ENABLED=true`; it remains disabled by default until migration 010 and a verified sender are configured.
- Added tests for outbox creation/idempotency, disabled-by-default behavior, and additive/RLS-protected migration shape.

Verification status: latest completed GitHub Actions run passed frontend tests/build and focused backend PostgreSQL regression tests. Production migrations 009 and 010 were applied on 2026-12-02 and verified: all three tables exist, RLS is enabled with zero public policies, and all new tables contain zero rows. The application code is not yet merged/deployed. Purchase email delivery remains disabled until a verified sender is confirmed and `PURCHASE_EMAILS_ENABLED=true` is configured.


## Follow-up implementation — finance admin email resend

- Added `POST /api/v1/admin/finance/payments/{payment_id}/resend-email`, protected by the existing `payment.read` permission.
- The endpoint only accepts confirmed package payments, reuses the unique outbox row, refuses to interrupt a currently running send, and resets failed/sent jobs for a bounded retry cycle.
- Every admin request records an `AdminAuditLog` entry; the Payments page displays delivery status and a Queue/Resend action.
- When the worker flag is disabled, the admin UI explicitly reports that the message is queued but delivery is not running.
- Added focused backend tests for authorization outcome, unpaid-payment rejection, idempotent requeue, and audit logging.

## Consolidated roadmap status — 2026-12-02

| Roadmap area | Status | Evidence / blocker |
|---|---|---|
| Architecture, data model, package pricing, cart, auth redirects | COMPLETE | PR #130 implementation and focused package/cart/order tests |
| Academic programme catalogue | COMPLETE (configured mappings) / BLOCKED (unverified remaining mappings) | Migration 011 creates all 19 programmes and maps only subjects whose exact names already exist. It does not assign speculative board/exam mappings. Mapping verification requires business-reviewed offering data. |
| Purchase, booking, refunds, and login return flows | COMPLETE | Individual and consolidated checkout, post-auth redirects, cart restoration, and explicit no-refund/Privacy Policy disclosure |
| Invoice generation and downloads | COMPLETE | Individual and consolidated branded PDF invoices; payer, parent, and finance-admin downloads |
| Tax/GST treatment | NOT APPLICABLE | No tax registration or GST rate was provided or invented. Invoices state no tax was added unless separately stated. |
| Purchase email automation | COMPLETE / BLOCKED from live delivery | Durable outbox, retries, idempotency, invoice attachment, worker, and resend UI are implemented. Live sending stays disabled until the Resend sender/domain is verified and a controlled production test is approved. |
| WhatsApp onboarding | COMPLETE (safe UX) / BLOCKED (provider API) | Existing official WhatsApp link and scheduling message are implemented. No Meta credentials or API onboarding provider access were present, so no credentials or live API workflow are fabricated. |
| Admin payments and invoice operations | COMPLETE | Status/provider/currency/search filters, pagination, individual/consolidated invoices, email resend, discount visibility, settlement status, and audit logs |
| Settlement reconciliation | COMPLETE (safe import) / BLOCKED (live exports) | Migration 015 and CSV reconciliation preserve transaction currency and explicit actual INR settlement; duplicate reports/payments are prevented. Provider settlement export format and live credential verification remain external inputs. |
| Student package entitlements and history | COMPLETE | Independent entitlements, purchase history, balance/booking/scheduled/completed visibility, and conservative legacy balance behaviour |
| Webhooks and idempotency | COMPLETE at application level | Signed provider verification, amount/currency checks, payment/order locking, repeated activation checks, and one outbox job per order |
| Currency and international checkout | COMPLETE / BLOCKED for GBP/EUR | INR/USD are supported. GBP/EUR remain feature-flagged off until merchant capability is verified. |
| Discount/custom quantity/multi-package checkout | COMPLETE | Server-owned discounts and quantity limits, immutable snapshots, and one order with one payment entitlements per package |
| Production migrations | NOT APPLIED | Migrations 012–015 are additive and have not been run in a production/shared environment without approval |

External configuration/blockers:

- Verified Resend sender/domain and `PURCHASE_EMAILS_ENABLED=true` in Railway.
- Verified Razorpay/Stripe settlement export and `actual_settlement_amount_inr` source.
- Merchant approval for `RAZORPAY_INTERNATIONAL_ENABLED=true` and GBP/EUR.
- Business-reviewed mappings for all 19 academic programmes and exact existing subject names.

## Verification — 2026-12-02

- Frontend unit tests: 18/18 passed.
- Frontend production build: passed; only the existing large-chunk advisory was emitted.
- Frontend lint: completed with warnings and no lint errors.
- Focused backend/package/invoice/settlement suite: 46/46 passed.
- Targeted package-currency and settlement follow-up: 7/7 passed.
- Related booking, schedule, and settlement suite: 16 passed.
- Complete backend suite: 78 passed, 0 failed.
- No production migration, environment-variable change, deployment, merge, or refund workflow was performed.
