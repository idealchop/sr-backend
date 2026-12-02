# River Partner API v1 (Smart Refill side of the River Bridge)

Contract: `idealchop/River-Mobile-App` PR #3 `docs/partner-api/openapi.yaml` (commit `aa192e8`).
Auth: the official **bridge-kit** verifier, vendored verbatim in `src/river-bridge/bridge-kit/`.

## Where it lives

- Mounted at `/river/v1` on the shared Express app (`src/index-api.ts`), before CORS, JSON
  parsing and the global limiter.
- Dev base: `https://asia-southeast1-aquaflow-management-suite.cloudfunctions.net/smartrefillV3ApiDev/river`
  -> Bridge env `RIVER_APP_SMART_REFILL_BASE_URL` = that value; the Bridge calls `{base}/v1/...`
  and signs `/v1/...`. We strip `/river` before verifying.
- Audience (`RIVER_APP_SMART_REFILL_AUDIENCE`, Bridge default `${base}/v1`) must equal the
  `audience` in our request keyring.
- **On only for `riverdb-dev`.** Prod (`riverdb`) returns 404 unless `RIVER_BRIDGE_PROD_ENABLED=true`.
  `RIVER_BRIDGE_ENABLED=false` is a kill switch. `RIVER_BRIDGE_WEBHOOKS_ENABLED=false` stops webhooks.

## Endpoints

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | /v1/health | none | `{status, apiVersion}` (+ app/env/db) |
| GET | /v1/shops?lat&lng&radiusKm&limit&cursor | shops:read | 3x3 geohash cells, each `limit(25)`; radius <= 200 |
| GET | /v1/shops/{id} | shops:read | `{shop}`; only `riverMobile.listed == true`, pinned, not deactivated |
| GET | /v1/shops/{id}/catalog | shops:read | `{items}`; containers as `container:<inventoryItemId>`, 0 centavos |
| GET | /v1/shops/{id}/availability?date | shops:read | `{date, inStock}` (delivery: no slots) |
| POST | /v1/orders | orders:write + Idempotency-Key | kind `delivery` only; 409 at 3 open requests |
| GET | /v1/orders/{id} | orders:read | only orders this caller created |
| POST | /v1/orders/{id}/cancel | orders:write + Idempotency-Key | requested, or accepted before dispatch; repeat = 200 |
| POST | /v1/orders/{id}/payment | orders:write + Idempotency-Key | Bridge reports an online (PayMongo) payment: `{status:"paid", method: online\|gcash\|paymaya\|grab_pay\|card, amountCentavos, reference: "pay_...", paidAt?}`. Pending order: written to the submission's `payload.payment` so acceptance creates a paid transaction. Accepted: appended to `payments[]` (row id `pay-river-<reference>`, capped at what is owed). Same reference = 200 duplicate; another reference on a paid order = 409; processed-but-no-transaction-yet = 503 (retry). Pay-at-shop orders never call it (cash/0 default). |
| POST | /v1/orders/{id}/check-in | orders:write | 409 (not applicable to delivery) |
| GET | /v1/customers/{ref}/memberships | orders:read | `{memberships: []}` |

## Order flow

`POST /orders` -> `businesses/{shopId}/raw_submissions` `PLACE_ORDER`, `pending_review`,
`metadata.sourceChannel = "river_mobile"` (owner Incoming queue). Owner accepts -> existing
processor writes `businesses/{shopId}/transactions/{id}` with `source: "river_mobile"`,
`riverOrderId`. Index: `river_bridge_orders/{sro_...}` (no phone numbers).

Status map: pending_review->requested; processed->accepted; pending/placed->accepted;
in-transit->in_progress; delivered/collected/completed->completed; failed/cancelled->cancelled;
station decline->declined. `ready` is never emitted.

## Webhooks

Dev triggers `riverBridgeSubmissionWebhookDev` / `riverBridgeTransactionWebhookDev`
(riverdb-dev only) -> `POST {bridge}/hooks/smart_refill`, signed with bridge-kit `signRequest`
(OIDC from the runtime service account + HMAC with the webhook-direction key). Event id
`evt_<sha256(orderId:status)>` is the Idempotency-Key. Forward-only; 3 attempts (0/1s/4s).

## Secrets (Secret Manager, project aquaflow-management-suite; read at runtime)

- `bridge-to-smart_refill-dev` (JSON): `allowedCallers[]`, `audience`, `keys[]`
  (`bridge-to-smart_refill-dev-vN`, >= 32 chars, `active|retired`, scopes). Max 2 active.
- `smart_refill-to-bridge-dev` (JSON): `url`, `audience`, `signingKeyId`, `keys[]`
  (`smart_refill-to-bridge-dev-vN`). Must differ from request keys.
- Runtime SA needs `roles/secretmanager.secretAccessor` on both.

## Firestore (riverdb-dev)

Indexes in `firestore.indexes.json`: businesses (`riverMobile.listed`, `riverMobile.geohash`),
river_bridge_orders (`shopId`, `customerRef`, `status`). TTL on `expireAt` for
river_bridge_nonces (10 min), river_bridge_idempotency (24 h), river_bridge_audit_logs (90 d),
river_bridge_webhook_events (30 d).

## Tests

`npx vitest run src/__tests__/unit/river-bridge` — checklist 1-13 using the Bridge's own signer,
openapi shapes, order lifecycle, status map, webhook round-trip through bridge-kit `verifyRequest`.
Live: `npm run conformance` in bridge-kit against the dev API, only after a dev deploy is approved.
