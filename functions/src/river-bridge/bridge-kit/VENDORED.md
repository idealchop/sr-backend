# Vendored: River `bridge-kit/src`

Copied verbatim (no edits) from `idealchop/River-Mobile-App`, PR #3,
branch `cursor/river-bridge-phase-0-839a`, commit `aa192e8ca9e4cade7b17ab3354e2af2466e5db95`,
path `bridge-kit/src/`. This is the official River Bridge reference verifier/signer
(OIDC + HMAC, canonical string, nonce + idempotency interfaces, problem bodies).

Smart Refill wires it in `../river-auth.ts` (verifyRequest), `../river-routes.ts`
(riverIdempotency) and `../river-webhooks.ts` (signRequest). Firestore-backed
NonceStore / IdempotencyStore adapters live in `../river-stores.ts`.

Do not edit these files in place. To update: re-copy from the merged River-Mobile-App
`bridge-kit/src` and record the new commit here. Excluded from ESLint (upstream style).
