# Per-env secrets (Secret Manager)

Do **not** mount the same Stripe / SendGrid / partner secrets into every environment’s Functions.

## Pattern

Logical name in code: `STRIPE_SECRET` via `defineSecret` / `createSecrets`.

Secret Manager **resource** id (Firebase CLI prefixes with the codebase `prefix`):

| Env | firebase.json `prefix` | Runtime SA | Secret Manager id |
|---|---|---|---|
| production | `prod` | `fn-prod@...` | `prod-STRIPE_SECRET` |
| qual | `qual` | `fn-qual@...` | `qual-STRIPE_SECRET` |
| cert | `cert` | `fn-cert@...` | `cert-STRIPE_SECRET` |

Each secret’s IAM grants **accessor** only to that env’s SA.

`npx firebase-multi-env provision` creates these resource ids. Helper:
`secretResourceId('qual', 'STRIPE_SECRET')` → `qual-STRIPE_SECRET`.

Projects mode (one project per env) uses the same prefixed ids by default. Set
`"secretNaming": "plain"` in `multi-env/skeleton.json` to use the bare name (`STRIPE_SECRET`).

## Create / rotate a value (projects mode)

List the name in `multi-env/skeleton.json` `secrets`, then:

```bash
npx firebase-multi-env secrets set STRIPE_SECRET --envs production:my-app-prod,qual:my-app-qual
npx firebase-multi-env secrets status --envs production:my-app-prod,qual:my-app-qual
```

`set` asks for each env's value with hidden input, creates the secret where missing and grants
the env's runtime SA access. Matching values across envs are refused unless you pass `--same`
(e.g. one shared mailbox). Rotate one env with `--only qual`. `status` warns when envs share a value.

## Create / rotate a value (databases mode)

```bash
PROJECT_ID=your-project-id
SECRET_ID=qual-STRIPE_SECRET

printf '%s' "$STRIPE_TEST" | gcloud secrets versions add "$SECRET_ID" \
  --project="$PROJECT_ID" --data-file=-
# (create first with provision scripts if the secret does not exist yet)
```

Never grant `fn-qual` access to `prod-*` secrets (databases mode).

## Wire in Functions (v2) — recommended

```ts
import { onRequest } from 'firebase-functions/v2/https';
import { createSecrets } from 'firebase-multi-env/server';

const secrets = createSecrets([
  // Local .env may use STRIPE_SECRET_KEY; cloud uses STRIPE_SECRET.
  { name: 'STRIPE_SECRET', envKeys: ['STRIPE_SECRET_KEY'] },
]);

export const api = onRequest(
  {
    serviceAccount: `fn-qual@${process.env.GCLOUD_PROJECT}.iam.gserviceaccount.com`,
    secrets: secrets.params,
  },
  async (req, res) => {
    const key = secrets.require('STRIPE_SECRET');
    res.json({ configured: Boolean(key) });
  },
);
```

Locally, set `STRIPE_SECRET` (or an `envKeys` alias) in `functions/config/<env>/.env`,
or use the `config` package: `createSecrets([{ name: 'STRIPE_SECRET', configKey: 'stripe.secretKey' }], { config })`.
On Cloud, mount `secrets.params` so Firebase injects Secret Manager values.

## Checklist

- [ ] Secret Manager ids match `${prefix}-${LOGICAL}` (not legacy `LOGICAL_QUAL`)
- [ ] IAM bindings are per SA — no project-wide secretAccessor for runtime SAs
- [ ] Functions pass `secrets: secrets.params` (or equivalent `defineSecret` list)
- [ ] CI deployer can create/update secrets; runtime SAs only accessor
- [ ] Per-env `configDir` / `.env` files are never copied into the wrong deploy
- [ ] Client `prefixes` match firebase.json `prefix` values
