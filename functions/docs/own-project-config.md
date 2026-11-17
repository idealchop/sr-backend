# Per-project configuration (standalone `smartrefill-app`)

All project-specific values are resolved in `src/config/project-env.ts`. Defaults keep the
legacy `aquaflow-management-suite` behaviour; the standalone project sets its values in the
committed, non-secret `functions/.env.smartrefill-app` (loaded by the Firebase CLI for
`--project smartrefill-app`).

| Env | Legacy default | smartrefill-app |
|---|---|---|
| `SMARTREFILL_FIREBASE_PROJECT_ID` | aquaflow-management-suite | smartrefill-app |
| `SMARTREFILL_FIRESTORE_DB` (prod tier) | riverdb | smartrefilldb |
| `SMARTREFILL_FIRESTORE_DB_DEV` (*Dev tier) | riverdb-dev | smartrefilldb-dev |
| `SMARTREFILL_TRIGGER_DB` / `_DEV` (deploy-time params) | `(default)` (unchanged legacy bug) / riverdb-dev | smartrefilldb / smartrefilldb-dev |
| `SMARTREFILL_FIREBASE_STORAGE_BUCKET`, `SMARTREFILL_ASSETS_BUCKET` | smartrefill-singapore | smartrefill-app.firebasestorage.app |
| `SMARTREFILL_API_URL` / `_DEV` | derived `https://asia-southeast1-<project>.cloudfunctions.net/smartrefillV3Api[Dev]` | derived |
| `SMARTREFILL_PUBLIC_APP_ORIGIN` | https://app.smartrefill.io | hosted.app (rehearsal) → app.smartrefill.io at cutover |
| `SMARTREFILL_DEV_APP_ORIGIN` | derived `https://dev-smartrefill--<project>.asia-southeast1.hosted.app` | derived |
| `SMARTREFILL_BIND_CREDENTIAL_SECRETS` | off (plain env) | true: web API key from Secret Manager, Admin SDK on ADC |
| `SMARTREFILL_REHEARSAL` | off | true until cutover: email → support sink, push skipped |

Guard: deployed functions throw when the database doesn't belong to their tier
(prod ↔ riverdb|smartrefilldb, dev ↔ riverdb-dev|smartrefilldb-dev), and a non-legacy
project has no default database. Dev jobs only run when `SMARTREFILL_DEV_JOBS_ENABLED=true`.

Deploy: `PROJECT_ID=smartrefill-app ./deploy.sh` (prod: API + trigger only unless
`DEPLOY_PROD_JOBS=1`) and `PROJECT_ID=smartrefill-app ENV=dev ./deploy.sh`.
