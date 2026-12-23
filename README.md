# firebase-multi-env

[![npm](https://img.shields.io/npm/v/firebase-multi-env.svg)](https://www.npmjs.com/package/firebase-multi-env)

**Hardened multi-environment Firebase isolation** with two modes:

- **`databases` (default):** one project — Origin → env → Firestore DB, shared Auth + `allowedEnvs`, pinned per-env deploys
- **`projects`:** one Firebase/GCP project per env — separate Auth, billing, and IAM; editable `multi-env/skeleton.json` + `provision` / `parity` / `sync-users`

> **Default production path:** pinned + per-env service accounts + secrets (`databases`). For full blast-radius isolation use `isolationMode: 'projects'` — see `templates/PROJECTS_ISOLATION.md`.

## Package layout

```text
src/           # runtime, server, functions, client
eslint/        # no-bare-admin-firestore, require-pinned-runtime
templates/     # rules, IAM, secrets, deploy isolation, project parity / projects
bin/           # grant-env, init, doctor, provision, parity, sync-users
```

Public imports:

| Import | Purpose |
|---|---|
| `firebase-multi-env/server` | `createEnvRuntime`, `createGetDb`, `createGetDbForEnv`, `createSecrets`, guards |
| `firebase-multi-env/functions-v1` | callable wrapper (v1) |
| `firebase-multi-env/functions-v2` | callable wrapper (v2) |
| `firebase-multi-env/http` | `onRequest` / Express-style wrapper |
| `firebase-multi-env/client` | callable (+ prefix) + client Firestore kit |
| `firebase-multi-env/eslint` | ESLint plugin (forbid bare Admin Firestore / require pinned) |

## Install

```bash
npm install firebase-multi-env
npm install firebase firebase-admin firebase-functions
```

Local link:

```bash
npm run build && npm link
# in your app
npm link firebase-multi-env
```

## Security model

| Request from | Database | Needs `allowedEnvs`? |
|---|---|---|
| Public env Hosting origin (e.g. prod) | that env's DB | **No** |
| Gated env Hosting origin (e.g. qual/cert) | that env's DB | **Yes** |
| Localhost → cloud gated env | gated DB | **Yes** |
| Full local emulators | emulator default DB | **No** (optional) |

Client `appEnv` is only a **hint** on localhost. Hosted Origin always wins when recognized.

This is **request routing** plus **pinned deploy isolation**. Pair with IAM, secrets, and CI for project-parity. It is not a cryptographic Hosting lock.

**Protects against:** client `appEnv` overrides, accidental dynamic DB selection, ungated non-prod access, wrong Origin on a pinned runtime, unpinned Cloud deploys (startup assert), silent `getDb()` outside request context (when configured), leaked emulator env vars on pinned deploys, bare Admin Firestore (ESLint + doctor).

**Does not automatically protect against:** overly broad service accounts, shared secrets, bad IAM/CI, or shared-project Auth/billing blast radius — close those with the templates under `multi-env/` after `init`.

Full matrix: [`SECURITY.md`](./SECURITY.md) and [`templates/THREAT_MODEL.md`](./templates/THREAT_MODEL.md).

## Isolation (`pinned`) — required for production

| `pinned` | Deploy shape | What Origin does |
|---|---|---|
| `false` (default) | One process may serve many envs | **Selects** which DB (**local/dev only**) |
| `true` | One deploy (+ SA) per env | **Confirms** the pinned env |

Deployed Cloud Functions **reject unpinned** config at startup unless `allowUnpinnedCloudDeploy: true`.

```ts
export const appEnvRuntime = createEnvRuntime({
  pinned: true,
  pinnedEnvironment: process.env.APP_ENV, // "qual" for the qual deploy
  environments: { /* ... */ },
  onResolveEnv: (event) => logger.info('env_resolved', event), // optional audit
});
```

Pinned defaults:

- Unknown / missing hosted Origin → **reject** (`rejectUnknownOrigin: true`). Native apps send no Origin: set `allowNativeClients: true` to accept origin-less requests that carry a verified ID token (in `projects` mode the token must be issued for the pinned project)
- `getDb()` / `getRuntimeEnv()` outside a request wrapper → **throw**
- Referer fallback → **off** (`allowRefererFallback: false`)
- Emulator host env vars on a real deploy → **refuse**
- Runtime refuses to serve any env other than the pinned one

Project-parity stack (via `init`):

- `multi-env/PROJECT_PARITY.md`
- `multi-env/iam-sa-per-env.md`
- `multi-env/secrets-per-env.md`
- `multi-env/deploy-isolation.md`
- `multi-env/github-actions.deploy.example.yml`
- Storage + Firestore rules snippets

Scripts and background jobs should use an explicit DB accessor (never rely on silent defaults):

```ts
import { createGetDb, createGetDbForEnv } from 'firebase-multi-env/server';

export const getDb = createGetDb(appEnvRuntime);
export const getDbForEnv = createGetDbForEnv(appEnvRuntime);

// in a scheduled job / script:
const db = getDbForEnv('qual');
```

### Secrets (Secret Manager)

List every secret in `multi-env/skeleton.json` (`"secrets": ["STRIPE_SECRET"]`) so each env gets the same set. Provision creates a placeholder and gives only that env's runtime service account access. Then set the real values for every env in one go (hidden input, never printed):

```bash
npx firebase-multi-env secrets set STRIPE_SECRET --envs production:my-app-prod,qual:my-app-qual
npx firebase-multi-env secrets status --envs production:my-app-prod,qual:my-app-qual
```

`set` refuses names that aren't in the skeleton, and refuses the same value in several envs (so a prod key can't be pasted into qual by accident) unless you pass `--same`. It reads every value before writing any. `--only qual` limits a run to some envs, e.g. to rotate one key. `status` shows each secret as set, placeholder or missing per env, warns when envs share a value, and exits 1 if any aren't set.

Secret ids are `prod-STRIPE_SECRET` / `qual-STRIPE_SECRET` (read in code with `secretResourceId(functionPrefixForEnv(env), 'STRIPE_SECRET')`). In projects mode, where each env has its own project, set `"secretNaming": "plain"` in the skeleton to use the bare `STRIPE_SECRET` instead. Read them with:

```ts
import { createSecrets } from 'firebase-multi-env/server';
import { onRequest } from 'firebase-functions/v2/https';

const secrets = createSecrets([
  { name: 'STRIPE_SECRET', envKeys: ['STRIPE_SECRET_KEY'] },
]);

export const api = onRequest({ secrets: secrets.params }, (req, res) => {
  const key = secrets.require('STRIPE_SECRET');
  res.json({ ok: Boolean(key) });
});
```

Local: set `STRIPE_SECRET` (or an alias) in `functions/config/<env>/.env`. Cloud: mount `secrets.params`. Details: `templates/secrets-per-env.md`.

Using the [`config`](https://www.npmjs.com/package/config) package instead of `.env`? Pass the instance and give each secret a `configKey`; lookup order is `process.env` → config → Secret Manager:

```ts
import config from 'config';

const secrets = createSecrets(
  [{ name: 'STRIPE_SECRET', configKey: 'stripe.secretKey' }], // from config/local.json
  { config },
);
```

Optional local hardening without pinning (not for Cloud deploys):

```ts
createEnvRuntime({
  pinned: false, // local/emulator only — blocked on Cloud unless allowUnpinnedCloudDeploy
  rejectUnknownOrigin: true,
  requireRequestContext: true,
  allowRefererFallback: false,
  environments: { /* ... */ },
});
```

## Quick start scaffolding

```bash
npx firebase-multi-env init
npx firebase-multi-env provision --project my-app --envs production,qual
npx firebase-multi-env doctor --strict
```

Writes:

- `firestore.rules.snippets/` (Firestore + Storage, gated + public)
- `MULTI_ENV_SETUP.md`
- `multi-env/` — project parity, IAM, secrets, deploy isolation, pinned examples, CI workflow
- `multi-env/provision/` — generated gcloud scripts (via `provision`)
### ESLint guardrails

```js
import multiEnv from 'firebase-multi-env/eslint';

export default [
  {
    plugins: { 'firebase-multi-env': multiEnv },
    rules: {
      'firebase-multi-env/no-bare-admin-firestore': 'error',
      'firebase-multi-env/require-pinned-runtime': 'error',
    },
  },
];
```
## One-time Firebase setup

```bash
firebase firestore:databases:create qual-env --location nam5
firebase firestore:databases:create cert-env --location nam5
firebase hosting:sites:create myapp-qual
firebase hosting:sites:create myapp-cert
firebase target:apply hosting qual myapp-qual
firebase target:apply hosting cert myapp-cert
firebase target:apply hosting prod myapp
```

Example `firebase.json` (same Functions source, unique `prefix` per env so IDs do not collide):

```json
{
  "functions": [
    { "source": "functions", "codebase": "prod", "prefix": "prod", "configDir": "functions/config/prod" },
    { "source": "functions", "codebase": "qual", "prefix": "qual", "configDir": "functions/config/qual" },
    { "source": "functions", "codebase": "cert", "prefix": "cert", "configDir": "functions/config/cert" }
  ],
  "firestore": [
    { "database": "(default)", "rules": "firestore.prod.rules", "indexes": "firestore.indexes.json" },
    { "database": "qual-env", "rules": "firestore.qual.rules", "indexes": "firestore.indexes.json" },
    { "database": "cert-env", "rules": "firestore.cert.rules", "indexes": "firestore.indexes.json" }
  ],
  "hosting": [
    {
      "target": "qual",
      "public": "dist",
      "rewrites": [{ "source": "/api/**", "function": { "functionId": "qual-api", "codebase": "qual" } }]
    },
    {
      "target": "cert",
      "public": "dist",
      "rewrites": [{ "source": "/api/**", "function": { "functionId": "cert-api", "codebase": "cert" } }]
    },
    {
      "target": "prod",
      "public": "dist",
      "rewrites": [{ "source": "/api/**", "function": { "functionId": "prod-api", "codebase": "prod" } }]
    }
  ]
}
```

Full example: `templates/firebase.codebases.example.json` (copied under `multi-env/` by `init`). Rules templates ship in `templates/` (and via `init`). Gated DBs must check `allowedEnvs`; prod should not.

## Cloud Functions (callables)

```ts
import {
  createEnvRuntime,
  createGetDb,
  createGetDbForEnv,
  requireAuth,
  requireOwner,
} from 'firebase-multi-env/server';
import { createWithAppEnvV1 } from 'firebase-multi-env/functions-v1';

export const appEnvRuntime = createEnvRuntime({
  pinned: true,
  pinnedEnvironment: process.env.APP_ENV,
  environments: {
    production: {
      database: '(default)',
      origins: ['https://myapp.web.app', 'https://myapp.firebaseapp.com'],
    },
    qual: {
      database: 'qual-env',
      origins: ['https://myapp-qual.web.app'],
      requireClaim: true,
    },
    cert: {
      database: 'cert-env',
      origins: ['https://myapp-cert.web.app'],
      requireClaim: true,
    },
  },
});

export const getDb = createGetDb(appEnvRuntime);
export const getDbForEnv = createGetDbForEnv(appEnvRuntime);
export const withAppEnv = createWithAppEnvV1(appEnvRuntime);

export const syncData = functions.https.onCall(withAppEnv(async (data, context) => {
  const auth = requireAuth(context.auth);
  requireOwner(auth, data.userId);
  const db = getDb();
  // ...
}));
```

Optional overrides: `HOST_ORIGINS_<ENV>` (comma-separated).

## HTTP functions

```ts
import { createWithAppEnvHttp } from 'firebase-multi-env/http';
import { onRequest } from 'firebase-functions/v2/https';

// verifyIdToken is recommended: onRequest does not populate req.auth by default.
const withHttp = createWithAppEnvHttp(appEnvRuntime, { verifyIdToken: true });

export const api = onRequest(withHttp(async (req, res) => {
  const db = getDb();
  res.json({ env: appEnvRuntime.getEnvTag() });
}));
```

Localhost hints: `x-app-env` header or `?appEnv=`.

iOS / Android clients: create the runtime with `allowNativeClients: true` and send `Authorization: Bearer <idToken>`. The wrapper then verifies tokens by default, and origin-less requests without one get a 401.

## Web client

```ts
import { createMultiEnvClient } from 'firebase-multi-env/client';
import { getFunctions } from 'firebase/functions';

const appEnv = import.meta.env.VITE_APP_ENV;
const { callable, getDb } = createMultiEnvClient({
  app,
  functions: getFunctions(app),
  appEnv,
  // Must match firebase.json functions[].prefix (CLI deploys `${prefix}-${name}`)
  prefixes: {
    production: 'prod',
    qual: 'qual',
    cert: 'cert',
  },
  databases: {
    production: '(default)',
    qual: 'qual-env',
    cert: 'cert-env',
  },
});

await callable('syncData')({ /* payload */ }); // → qual-syncData when appEnv is "qual"
const db = getDb();
```

Or use `createCallable` / `resolveFunctionId` / `createGetClientFirestore` individually.

## Grant environment access

### databases mode (shared Auth)

Auth is **shared** in one Firebase project. Non-prod access uses `allowedEnvs` claims:

```bash
gcloud auth application-default login
npx firebase-multi-env grant-env qual --project my-project you@email.com
```

### projects mode (separate Auth)

```bash
npx firebase-multi-env init --mode projects
npx firebase-multi-env provision --mode projects --envs production:my-app-prod,qual:my-app-qual
npx firebase-multi-env sync-users --emails you@email.com --envs qual:my-app-qual
```

Edit `multi-env/skeleton.json` then re-run `parity` when the shared shape changes. See `templates/PROJECTS_ISOLATION.md`.

To give every env the same BigQuery datasets, list them in the skeleton. Provision turns on BigQuery and creates each dataset that is missing (`location` defaults to `US`). Tables stay with your app, since their columns change with your code. Put the BigQuery roles the runtime needs, such as `roles/bigquery.jobUser` and `roles/bigquery.dataEditor`, in `runtimeSa.roles`.

```json
"bigquery": { "datasets": [{ "id": "analytics", "location": "US" }] }
```

## Provision per-env IAM (scripts only)

Generate reviewable `gcloud` scripts for runtime SAs, Storage buckets, and secret accessors:

```bash
npx firebase-multi-env provision --project my-project --envs production,qual,cert
bash multi-env/provision/provision.all.sh
```

See `templates/PROVISION.md`. Scripts do not call GCP until you run them.
## What this package covers

- Origin → environment → Firestore database routing
- **Pinned production path** (unpinned blocked on Cloud deploys by default)
- Gated-env allowlist claims for Functions (callable + HTTP)
- Hardened Origin parsing (no multi-value / `null` / non-http schemes)
- Optional Referer fallback (off by default when pinned)
- Emulator-env leak refusal on deployed pinned functions
- `getDbForEnv` for scripts/jobs; fail-closed `getDb` when request context is required
- `onResolveEnv` audit hook
- Optional HTTP ID token verification
- Client callable + Firestore helpers (`prefixes` / `resolveFunctionId` for firebase.json `prefix`)
- Server guards (`requireAuth`, `requireOwner`, `requireClaim`)
- Secret Manager helpers (`createSecrets`, `secretResourceId`) — mount `secrets.params` on Functions; local `.env` aliases via `envKeys`
- Rules templates (Firestore + Storage) + `init` / `doctor --strict`
- ESLint plugin (`no-bare-admin-firestore`, `require-pinned-runtime`)
- CLI grant/revoke for `allowedEnvs` (shared Auth + claims)
- CLI `provision` — generate per-env SA / bucket / secret gcloud scripts
- CLI `secrets set` / `secrets status` — write a skeleton secret to every env, check none are missing
- Templates for per-env SAs, secrets, deploy isolation, project-parity checklist

Still app-owned: Auth UI/sign-in flows, domain-specific RBAC, live IAM bindings, org policies, and full product security rules beyond the templates.

## Releasing

Releases use [semantic-release](https://semantic-release.org/) on `main`.

1. npm granular token (read/write + bypass 2FA)
2. GitHub Actions secret `NPM_SECRET` (mapped to `NPM_TOKEN` in the workflow)
3. Conventional Commits: `fix:` patch, `feat:` minor, `BREAKING CHANGE` / `feat!:` major

## License

MIT
