# firebase-multi-env

[![npm](https://img.shields.io/npm/v/firebase-multi-env.svg)](https://www.npmjs.com/package/firebase-multi-env)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Run production, qual, cert and any other environments of a Firebase app without them leaking into each other. Each request is routed to the right environment and database, each deploy is pinned to one environment, and a CLI sets up matching projects, service accounts, secrets and datasets for every environment.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Choose a mode](#choose-a-mode)
- [Quick start](#quick-start)
- [Guides](#guides)
  - [Server runtime](#server-runtime)
  - [Callable functions](#callable-functions)
  - [HTTP functions](#http-functions)
  - [Web client](#web-client)
  - [Secrets](#secrets)
  - [Scripts and background jobs](#scripts-and-background-jobs)
  - [BigQuery datasets](#bigquery-datasets)
  - [Valkey](#valkey)
  - [ESLint rules](#eslint-rules)
  - [Firebase setup for databases mode](#firebase-setup-for-databases-mode)
- [CLI reference](#cli-reference)
- [Skeleton reference](#skeleton-reference)
- [Security model](#security-model)
- [Templates](#templates)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Routing:** request origin → environment → Firestore database, with hardened origin parsing.
- **Pinned deploys:** each deploy serves exactly one environment; unpinned config is refused on Cloud.
- **Gated environments:** non-production environments need an `allowedEnvs` claim (databases mode) or a user in that project (projects mode).
- **Secrets:** per-environment Secret Manager secrets, set for every environment in one command.
- **Provisioning:** reviewable `gcloud` scripts for projects, service accounts, IAM roles, buckets, secrets, BigQuery datasets and small Valkey servers.
- **Guardrails:** ESLint rules and `doctor --strict` catch bare Admin Firestore use and unpinned runtimes.
- **Clients:** callable and Firestore helpers for web apps, and token checks for native apps.

## Requirements

- Node.js 18 or later
- `firebase`, `firebase-admin` and `firebase-functions` in your app (peer dependencies; install the ones you use)
- For the CLI's generated scripts: the [gcloud CLI](https://cloud.google.com/sdk/docs/install), which includes `bq`, and optionally the [Firebase CLI](https://firebase.google.com/docs/cli)

## Install

```bash
npm install firebase-multi-env
```

| Import | What it gives you |
|---|---|
| `firebase-multi-env/server` | `createEnvRuntime`, `createGetDb`, `createGetDbForEnv`, `createSecrets`, guards |
| `firebase-multi-env/functions-v1` | Callable wrapper for Functions v1 |
| `firebase-multi-env/functions-v2` | Callable wrapper for Functions v2 |
| `firebase-multi-env/http` | `onRequest` and Express-style wrapper |
| `firebase-multi-env/client` | Web callable helpers and Firestore kit |
| `firebase-multi-env/eslint` | ESLint plugin |

## Choose a mode

| | `databases` (default) | `projects` |
|---|---|---|
| Layout | One Firebase project, one Firestore database per environment | One Firebase project per environment |
| Auth | Shared; non-production access via `allowedEnvs` claims | Separate per environment |
| Billing and IAM | Shared | Separate per environment |
| Set up with | `init`, `provision --project` | `init --mode projects`, `provision --mode projects` |
| Best for | Small teams, quick setup | Full isolation between environments |

Both modes use pinned deploys in production. See [`templates/PROJECTS_ISOLATION.md`](./templates/PROJECTS_ISOLATION.md) for projects mode in depth.

## Quick start

**Databases mode:**

```bash
npx firebase-multi-env init
npx firebase-multi-env provision --project my-app --envs production,qual
bash multi-env/provision/provision.all.sh
npx firebase-multi-env grant-env qual --project my-app you@example.com
npx firebase-multi-env doctor --strict
```

**Projects mode:**

```bash
npx firebase-multi-env init --mode projects
# edit multi-env/skeleton.json
npx firebase-multi-env provision --mode projects --envs production:my-app-prod,qual:my-app-qual
bash multi-env/provision/provision.all.sh
npx firebase-multi-env secrets set STRIPE_SECRET --envs production:my-app-prod,qual:my-app-qual
npx firebase-multi-env sync-users --emails you@example.com --envs qual:my-app-qual
```

`init` writes rules snippets, `MULTI_ENV_SETUP.md`, and a `multi-env/` folder with IAM, secrets and deploy guides and an example CI workflow. `provision` only writes scripts; nothing changes in Google Cloud until you run them.

## Guides

### Server runtime

Create one runtime and share it across your functions. In production, pin it to the deploy's environment:

```ts
import { createEnvRuntime } from 'firebase-multi-env/server';

export const appEnvRuntime = createEnvRuntime({
  pinned: true,
  pinnedEnvironment: process.env.APP_ENV, // "qual" for the qual deploy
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
  },
  onResolveEnv: (event) => logger.info('env_resolved', event), // optional audit hook
});
```

| `pinned` | Deploy shape | What the origin does |
|---|---|---|
| `false` (default) | One process may serve many environments | Selects the database (local and development only) |
| `true` | One deploy and service account per environment | Confirms the pinned environment |

When pinned:

- An unknown or missing origin is rejected (`rejectUnknownOrigin: true`). Native apps send no origin; set `allowNativeClients: true` to accept requests with a verified ID token instead. In projects mode the token must come from the pinned project.
- `getDb()` and `getRuntimeEnv()` throw outside a request wrapper.
- The Referer fallback is off (`allowRefererFallback: false`).
- Emulator environment variables on a real deploy are refused.
- The runtime refuses every environment except the pinned one.

Deployed functions refuse unpinned config at startup unless you set `allowUnpinnedCloudDeploy: true`. You can override an environment's origins with `HOST_ORIGINS_<ENV>` (comma-separated).

For local work without pinning, you can still turn on the strict checks:

```ts
createEnvRuntime({
  pinned: false, // local and emulators only
  rejectUnknownOrigin: true,
  requireRequestContext: true,
  allowRefererFallback: false,
  environments: { /* ... */ },
});
```

### Callable functions

```ts
import * as functions from 'firebase-functions/v1';
import { createGetDb, requireAuth, requireOwner } from 'firebase-multi-env/server';
import { createWithAppEnvV1 } from 'firebase-multi-env/functions-v1';
import { appEnvRuntime } from './runtime';

const getDb = createGetDb(appEnvRuntime);
const withAppEnv = createWithAppEnvV1(appEnvRuntime);

export const syncData = functions.https.onCall(withAppEnv(async (data, context) => {
  const auth = requireAuth(context.auth);
  requireOwner(auth, data.userId);
  const db = getDb(); // the database for this request's environment
  // ...
}));
```

Use `firebase-multi-env/functions-v2` for v2 callables.

### HTTP functions

```ts
import { onRequest } from 'firebase-functions/v2/https';
import { createWithAppEnvHttp } from 'firebase-multi-env/http';

// onRequest doesn't fill req.auth, so let the wrapper verify ID tokens.
const withHttp = createWithAppEnvHttp(appEnvRuntime, { verifyIdToken: true });

export const api = onRequest(withHttp(async (req, res) => {
  res.json({ env: appEnvRuntime.getEnvTag() });
}));
```

On localhost you can pick an environment with the `x-app-env` header or `?appEnv=`. iOS and Android apps should send `Authorization: Bearer <idToken>`, with `allowNativeClients: true` on the runtime; requests with no origin and no token get a 401.

### Web client

```ts
import { getFunctions } from 'firebase/functions';
import { createMultiEnvClient } from 'firebase-multi-env/client';

const { callable, getDb } = createMultiEnvClient({
  app,
  functions: getFunctions(app),
  appEnv: import.meta.env.VITE_APP_ENV,
  // Must match firebase.json functions[].prefix
  prefixes: { production: 'prod', qual: 'qual' },
  databases: { production: '(default)', qual: 'qual-env' },
});

await callable('syncData')({ /* payload */ }); // calls qual-syncData when appEnv is "qual"
const db = getDb();
```

`createCallable`, `resolveFunctionId` and `createGetClientFirestore` are also exported on their own. The client's `appEnv` is only a hint on localhost; a recognized hosted origin always wins.

### Secrets

List every secret in the skeleton (`"secrets": ["STRIPE_SECRET"]`) so each environment gets the same set. `provision` creates a placeholder and gives only that environment's runtime service account access. Then set the real values:

```bash
npx firebase-multi-env secrets set STRIPE_SECRET --envs production:my-app-prod,qual:my-app-qual
npx firebase-multi-env secrets status --envs production:my-app-prod,qual:my-app-qual
```

- `set` asks for each value with hidden input and reads them all before writing any.
- It refuses names that aren't in the skeleton, and the same value in several environments (so a production key can't be pasted into qual by accident) unless you pass `--same`.
- `--only qual` limits a run to some environments, for example to rotate one key.
- `status` shows each secret as set, placeholder or missing, warns when environments share a value, and exits 1 if any aren't set.

Secret ids are `prod-STRIPE_SECRET` and `qual-STRIPE_SECRET` by default (`secretResourceId(functionPrefixForEnv(env), 'STRIPE_SECRET')`). In projects mode, set `"secretNaming": "plain"` to use the bare `STRIPE_SECRET`.

Read them in code:

```ts
import { onRequest } from 'firebase-functions/v2/https';
import { createSecrets } from 'firebase-multi-env/server';

const secrets = createSecrets([
  { name: 'STRIPE_SECRET', envKeys: ['STRIPE_SECRET_KEY'] },
]);

export const api = onRequest({ secrets: secrets.params }, (req, res) => {
  const key = secrets.require('STRIPE_SECRET');
  res.json({ ok: Boolean(key) });
});
```

Locally, set `STRIPE_SECRET` (or an alias from `envKeys`) in `functions/config/<env>/.env`. If you use the [`config`](https://www.npmjs.com/package/config) package, pass it in and give each secret a `configKey`; lookups go `process.env`, then config, then Secret Manager:

```ts
import config from 'config';

const secrets = createSecrets(
  [{ name: 'STRIPE_SECRET', configKey: 'stripe.secretKey' }],
  { config },
);
```

More in [`templates/secrets-per-env.md`](./templates/secrets-per-env.md).

### Scripts and background jobs

Scheduled jobs and scripts have no request to route, so name the environment explicitly:

```ts
import { createGetDbForEnv } from 'firebase-multi-env/server';

const getDbForEnv = createGetDbForEnv(appEnvRuntime);
const db = getDbForEnv('qual');
```

### BigQuery datasets

In projects mode, list the datasets every environment needs in the skeleton:

```json
"bigquery": { "datasets": [{ "id": "analytics", "location": "US" }] }
```

`provision` then turns on the BigQuery API and creates each missing dataset in every project. `location` defaults to `US`. Add the roles your runtime needs, such as `roles/bigquery.jobUser` and `roles/bigquery.dataEditor`, to `runtimeSa.roles`. Create tables from your app's own tooling, since their columns follow your code.

### Valkey

In projects mode, the skeleton can add a small [Valkey](https://valkey.io) server to a project, for shared counters such as rate limits:

```json
"valkey": { "instances": [{ "name": "limits", "envs": ["production"] }] }
```

`provision` then creates, in each listed environment (every environment when `envs` is left out):

- a Compute Engine VM named `limits-valkey`, with no public address, running Valkey in memory only, so nothing is saved to disk;
- a firewall rule that lets only the `default` subnet reach port 6379, and a fixed internal address;
- a random password in Secret Manager (`LIMITS_PASSWORD` by default), readable by the VM and the runtime service account;
- a Docker Hub mirror in Artifact Registry, which the VM pulls Valkey from through Private Google Access.

Cloud Run reaches it with Direct VPC egress (`--network=default --subnet=default --vpc-egress=private-ranges-only`). The script prints the address at the end.

| Field | Default | Meaning |
|---|---|---|
| `name` | required | Prefix for every resource; lowercase letters, digits and dashes |
| `envs` | every env | Environments that get the instance |
| `zone` | `us-central1-a` | Where the VM runs |
| `machineType` | `e2-micro` | VM size. One e2-micro in some US regions is in Compute Engine's free tier |
| `image` | `valkey/valkey:9.2.2` | Docker Hub image, pinned to a version |
| `maxMemoryMb` | `256` | Memory Valkey may use; the oldest keys go first when full |
| `passwordSecret` | `NAME_PASSWORD` | Secret holding the password. Don't also list it in `secrets` |

### ESLint rules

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

### Firebase setup for databases mode

Create a database and Hosting site per environment:

```bash
firebase firestore:databases:create qual-env --location nam5
firebase hosting:sites:create myapp-qual
firebase target:apply hosting qual myapp-qual
firebase target:apply hosting prod myapp
```

Deploy the same functions source once per environment, each with its own `prefix` so function ids don't collide:

```json
{
  "functions": [
    { "source": "functions", "codebase": "prod", "prefix": "prod", "configDir": "functions/config/prod" },
    { "source": "functions", "codebase": "qual", "prefix": "qual", "configDir": "functions/config/qual" }
  ],
  "firestore": [
    { "database": "(default)", "rules": "firestore.prod.rules", "indexes": "firestore.indexes.json" },
    { "database": "qual-env", "rules": "firestore.qual.rules", "indexes": "firestore.indexes.json" }
  ],
  "hosting": [
    {
      "target": "qual",
      "public": "dist",
      "rewrites": [{ "source": "/api/**", "function": { "functionId": "qual-api", "codebase": "qual" } }]
    },
    {
      "target": "prod",
      "public": "dist",
      "rewrites": [{ "source": "/api/**", "function": { "functionId": "prod-api", "codebase": "prod" } }]
    }
  ]
}
```

A fuller example is in [`templates/firebase.codebases.example.json`](./templates/firebase.codebases.example.json). Rules for gated databases must check `allowedEnvs`; production rules should not.

## CLI reference

Run any command with `npx firebase-multi-env <command>`. Run it with no command to print this list.

| Command | What it does |
|---|---|
| `init [--mode databases\|projects] [--dir <path>] [--force]` | Writes rules snippets, setup guide and `multi-env/` templates |
| `doctor [--dir <path>] [--strict]` | Checks your repo for unpinned runtimes, bare Admin Firestore and missing setup |
| `provision --project <id> --envs <list>` | Databases mode: writes per-environment `gcloud` scripts |
| `provision --mode projects --envs name:projectId,...` | Projects mode: writes per-project scripts from the skeleton |
| `parity [iam\|auth-config\|all] --envs name:projectId,...` | Writes IAM scripts and an Auth settings checklist from the skeleton |
| `sync-users --emails a@x,b@y --envs name:projectId,... [--no-create]` | Creates the same users in each project's Auth |
| `grant-env <env> [--revoke] [--claim allowedEnvs] [--project <id>] <email>` | Databases mode: grants or revokes access to a gated environment |
| `secrets set <NAME> --envs name:projectId,... [--only env,...] [--same]` | Sets a skeleton secret in every environment |
| `secrets status --envs name:projectId,... [--only env,...]` | Shows which secrets are set, placeholders or missing |

`provision` options:

| Option | Meaning |
|---|---|
| `--mode databases\|projects` | Default `databases` |
| `--project <id>` | Required in databases mode |
| `--envs <list>` | Databases mode: `name` or `name:db-id`. Projects mode: `name:projectId` |
| `--billing-account <id>` | Projects mode: link this billing account to new projects |
| `--skip-create-project` | Projects mode: the projects must already exist |
| `--secrets <list>` | Databases mode secret names (projects mode reads the skeleton) |
| `--skeleton <path>` | Default `multi-env/skeleton.json` |
| `--location <region>` | Default `us-central1` |
| `--dir <path>` | Output folder |
| `--print` | Print the scripts instead of writing files |

`grant-env` and `sync-users` use your application default credentials (`gcloud auth application-default login`) and the `firebase-admin` installed in your app.

## Skeleton reference

Projects mode reads `multi-env/skeleton.json`, which `init --mode projects` creates. Every environment is provisioned from it, so they stay the same.

```json
{
  "version": 1,
  "isolationMode": "projects",
  "services": { "firestore": true, "hosting": true, "functions": true, "storage": true },
  "runtimeSa": {
    "idPattern": "fn-{env}",
    "roles": ["roles/datastore.user", "roles/secretmanager.secretAccessor", "roles/storage.objectAdmin"]
  },
  "deploy": { "roles": ["roles/firebase.admin", "roles/iam.serviceAccountUser"] },
  "secrets": ["STRIPE_SECRET"],
  "secretNaming": "prefixed",
  "auth": {
    "providers": ["password", "google.com"],
    "authorizedDomainPatterns": ["{projectId}.web.app", "{projectId}.firebaseapp.com"]
  },
  "syncUsers": { "claimKeys": [] },
  "bigquery": { "datasets": [{ "id": "analytics", "location": "US" }] }
}
```

| Field | Required | Meaning |
|---|---|---|
| `isolationMode` | Yes | Must be `"projects"` |
| `services` | No | Which Firebase services each project uses. All default to `true` |
| `runtimeSa.idPattern` | Yes | Runtime service account id; `{env}` becomes `prod`, `qual`, … |
| `runtimeSa.roles` | Yes | Project roles granted to the runtime service account |
| `deploy.roles` | No | Roles your CI deploy account needs |
| `secrets` | Yes | Secret names created in every project (may be empty) |
| `secretNaming` | No | `"prefixed"` (`prod-NAME`, default) or `"plain"` (`NAME`) |
| `auth.providers` | Yes | Sign-in providers to turn on |
| `auth.authorizedDomainPatterns` | No | Authorized domains; `{projectId}` is filled in |
| `syncUsers.claimKeys` | No | Reserved for custom claims; not used yet |
| `bigquery.datasets` | No | Datasets created in every project; `location` defaults to `US` |
| `valkey.instances` | No | Small Valkey servers; see [Valkey](#valkey) |

Edit the skeleton, then run `provision` or `parity` again to refresh the scripts.

## Security model

| Request from | Database | Needs `allowedEnvs`? |
|---|---|---|
| Public environment's origin (for example production) | That environment's database | No |
| Gated environment's origin (for example qual) | That environment's database | Yes |
| Localhost to a gated cloud environment | The gated database | Yes |
| Local emulators | Emulator database | No (optional) |

This package handles request routing and pinned deploys. It is not a cryptographic lock on Hosting, so pair it with per-environment IAM, secrets and CI.

**It protects against:** client overrides of `appEnv`, accidental dynamic database selection, ungated non-production access, the wrong origin reaching a pinned runtime, unpinned Cloud deploys, silent `getDb()` calls outside a request, emulator variables leaking into deploys, and bare Admin Firestore use.

**It doesn't on its own protect against:** overly broad service accounts, secrets shared across environments, weak IAM or CI, or the shared Auth and billing of databases mode. The templates from `init` cover those.

Your app still owns sign-in flows, its own roles and permissions, live IAM bindings, org policies, and security rules beyond the templates.

See [`SECURITY.md`](./SECURITY.md) and [`templates/THREAT_MODEL.md`](./templates/THREAT_MODEL.md). To report a vulnerability, follow [`SECURITY.md`](./SECURITY.md).

## Templates

`init` copies these into your repo:

| Template | Covers |
|---|---|
| `PROJECT_PARITY.md` | Checklist for keeping environments the same |
| `PROJECTS_ISOLATION.md` | Projects mode in depth |
| `iam-sa-per-env.md` | One service account per environment |
| `secrets-per-env.md` | Secret naming and access |
| `deploy-isolation.md` | Pinned deploys and function prefixes |
| `PROVISION.md` | Running the generated scripts |
| `THREAT_MODEL.md` | What each control protects against |
| `github-actions.deploy*.example.yml` | Example CI deploy workflows |
| `*.rules.snippet` | Firestore and Storage rules, gated and public |

## Contributing

Issues and pull requests are welcome. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for setup, tests and how releases work.

## License

[MIT](./LICENSE)
