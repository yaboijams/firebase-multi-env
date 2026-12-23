import { describe, expect, it } from 'vitest';
import {
  defaultProjectSkeleton,
  resolveSaId,
  validateProjectSkeleton,
} from '../../bin/lib/skeleton.mjs';
import {
  buildProjectProvisionFiles,
  parseProjectEnvs,
  parseProvisionArgs,
} from '../../bin/lib/provision.mjs';
import {
  parseParityArgs,
  buildParityFiles,
  syncUsersAcrossProjects,
} from '../../bin/lib/parity.mjs';
import { assertClientProjectId } from '../../src/client/createClient.js';

describe('skeleton', () => {
  it('validates the default skeleton', () => {
    const skeleton = validateProjectSkeleton(defaultProjectSkeleton());
    expect(skeleton.isolationMode).toBe('projects');
    expect(skeleton.runtimeSa.roles.length).toBeGreaterThan(0);
  });

  it('rejects missing roles', () => {
    expect(() =>
      validateProjectSkeleton({
        ...defaultProjectSkeleton(),
        runtimeSa: { idPattern: 'fn-{env}', roles: [] },
      }),
    ).toThrow(/roles/);
  });

  it('resolves SA id pattern', () => {
    expect(resolveSaId('fn-{env}', 'production')).toBe('fn-prod');
    expect(resolveSaId('runtime-{env}', 'qual')).toBe('runtime-qual');
  });
});

describe('projects provision', () => {
  it('parses name:projectId envs', () => {
    const envs = parseProjectEnvs('production:app-prod,qual:app-qual');
    expect(envs).toHaveLength(2);
    expect(envs[0]).toMatchObject({ name: 'production', projectId: 'app-prod' });
    expect(envs[1]).toMatchObject({ name: 'qual', projectId: 'app-qual' });
  });

  it('rejects duplicate project ids', () => {
    expect(() => parseProjectEnvs('a:same,b:same')).toThrow(/Duplicate projectId/);
  });

  it('parses --mode projects', () => {
    const opts = parseProvisionArgs([
      '--mode',
      'projects',
      '--envs',
      'production:app-prod,qual:app-qual',
      '--print',
    ]);
    expect(opts.mode).toBe('projects');
    expect(opts.printOnly).toBe(true);
  });

  it('builds project provision files from skeleton', () => {
    const skeleton = defaultProjectSkeleton();
    const result = buildProjectProvisionFiles({
      envsRaw: 'production:app-prod,qual:app-qual',
      printOnly: true,
      skeleton,
    });
    expect(result.files.some((f) => f.path.includes('provision.qual.sh'))).toBe(true);
    expect(result.files.some((f) => f.content.includes('app-qual'))).toBe(true);
    expect(result.envs[1]?.saId).toBe('fn-qual');
    const qualScript = result.files.find((f) => f.path.includes('provision.qual.sh'))?.content ?? '';
    expect(qualScript).toContain('firebase projects:create');
    expect(qualScript).toContain('Creating Firebase/GCP project');
  });

  it('includes billing link and can skip project create', () => {
    const skeleton = defaultProjectSkeleton();
    const withBilling = buildProjectProvisionFiles({
      envsRaw: 'qual:app-qual',
      printOnly: true,
      skeleton,
      billingAccount: '01ABCD-EFGH12-IJKL34',
    });
    expect(withBilling.files[0]?.content).toContain('gcloud billing projects link');
    expect(withBilling.files[0]?.content).toContain('01ABCD-EFGH12-IJKL34');
    expect(withBilling.files[0]?.content).toContain(
      'if [ "${CURRENT_BILLING}" = "billingAccounts/${BILLING_ACCOUNT}" ]; then',
    );
    expect(withBilling.files[0]?.content).toContain('already linked');

    const skipped = buildProjectProvisionFiles({
      envsRaw: 'qual:app-qual',
      printOnly: true,
      skeleton,
      createProject: false,
    });
    expect(skipped.files[0]?.content).toContain('createProject=false');
    expect(skipped.files[0]?.content).not.toContain('firebase projects:create');
  });

  it('turns on BigQuery and creates each dataset when the skeleton lists datasets', () => {
    const skeleton = validateProjectSkeleton({
      ...defaultProjectSkeleton(),
      bigquery: { datasets: [{ id: 'analytics', location: 'us-central1' }, 'traces'] },
    });
    const result = buildProjectProvisionFiles({ envsRaw: 'qual:app-qual', printOnly: true, skeleton });
    const script = result.files[0]?.content ?? '';
    expect(script).toContain('gcloud services enable bigquery.googleapis.com --project="${PROJECT_ID}"');
    expect(script).toContain('DATASET="${PROJECT_ID}:analytics"');
    expect(script).toContain('bq --project_id="${PROJECT_ID}" --location="us-central1" mk --dataset "${DATASET}"');
    expect(script).toContain('bq --project_id="${PROJECT_ID}" --location="US" mk --dataset "${DATASET}"');
    const readme = result.files.find((f) => f.path.endsWith('README.md'))?.content ?? '';
    expect(readme).toContain('`analytics` (us-central1), `traces` (US)');
  });

  it('leaves BigQuery out when the skeleton lists no datasets', () => {
    const result = buildProjectProvisionFiles({
      envsRaw: 'qual:app-qual',
      printOnly: true,
      skeleton: validateProjectSkeleton(defaultProjectSkeleton()),
    });
    expect(result.files[0]?.content).not.toContain('bigquery');
  });
});

describe('skeleton bigquery', () => {
  const withDatasets = (datasets: unknown) =>
    validateProjectSkeleton({ ...defaultProjectSkeleton(), bigquery: { datasets } });

  it('defaults to no datasets', () => {
    expect(validateProjectSkeleton(defaultProjectSkeleton()).bigquery).toEqual({ datasets: [] });
  });

  it('rejects a bigquery block without a datasets list', () => {
    expect(() =>
      validateProjectSkeleton({ ...defaultProjectSkeleton(), bigquery: {} }),
    ).toThrow(/datasets must be an array/);
  });

  it('rejects invalid, repeated or badly located datasets', () => {
    expect(() => withDatasets(['bad-name'])).toThrow(/not a valid dataset id/);
    expect(() => withDatasets(['analytics', { id: 'analytics' }])).toThrow(/listed twice/);
    expect(() => withDatasets([{ id: 'analytics', location: 'us central' }])).toThrow(/invalid location/);
  });
});

describe('skeleton valkey', () => {
  const withInstances = (instances: unknown, extra: Record<string, unknown> = {}) =>
    validateProjectSkeleton({ ...defaultProjectSkeleton(), ...extra, valkey: { instances } });

  it('defaults to no instances, and fills in an instance from its name', () => {
    expect(validateProjectSkeleton(defaultProjectSkeleton()).valkey).toEqual({ instances: [] });
    expect(withInstances([{ name: 'limits' }]).valkey?.instances[0]).toEqual({
      name: 'limits',
      envs: null,
      zone: 'us-central1-a',
      machineType: 'e2-micro',
      image: 'valkey/valkey:9.2.2',
      maxMemoryMb: 256,
      passwordSecret: 'LIMITS_PASSWORD',
    });
  });

  it('rejects bad instances', () => {
    expect(() => validateProjectSkeleton({ ...defaultProjectSkeleton(), valkey: {} })).toThrow(/instances must be an array/);
    expect(() => withInstances([{ name: 'Limits' }])).toThrow(/not a valid name/);
    expect(() => withInstances([{ name: 'a' }, { name: 'a' }])).toThrow(/listed twice/);
    expect(() => withInstances([{ name: 'a', zone: 'us-central1' }])).toThrow(/invalid zone/);
    expect(() => withInstances([{ name: 'a', image: 'valkey' }])).toThrow(/invalid image/);
    expect(() => withInstances([{ name: 'a', maxMemoryMb: 8 }])).toThrow(/maxMemoryMb/);
    expect(() => withInstances([{ name: 'a', envs: [] }])).toThrow(/envs must be a non-empty array/);
    expect(() => withInstances([{ name: 'a' }], { secrets: ['A_PASSWORD'] })).toThrow(/made by valkey/);
  });

  it('provisions an instance only in the envs it lists', () => {
    const skeleton = withInstances([
      { name: 'limits', envs: ['production'], passwordSecret: 'VALKEY_PASSWORD', maxMemoryMb: 128 },
    ]);
    const result = buildProjectProvisionFiles({
      envsRaw: 'production:app-prod,qual:app-qual',
      printOnly: true,
      skeleton,
    });
    const prod = result.files.find((f) => f.path.endsWith('provision.production.sh'))?.content ?? '';
    const qual = result.files.find((f) => f.path.endsWith('provision.qual.sh'))?.content ?? '';
    expect(qual).not.toContain('valkey');
    expect(prod).toContain('gcloud compute instances create "limits-valkey"');
    expect(prod).toContain('--machine-type="e2-micro"');
    expect(prod).toContain('--no-address');
    expect(prod).toContain('--allow=tcp:6379 --source-ranges="${VALKEY_RANGE}"');
    expect(prod).toContain('gcloud secrets create "VALKEY_PASSWORD"');
    expect(prod).toContain('us-central1-docker.pkg.dev/app-prod/limits-mirror/valkey/valkey:9.2.2');
    expect(prod).toContain('maxmemory 128mb');
    expect(prod).toContain('iptables -w -A INPUT -p tcp --dport 6379 -j ACCEPT');
    const readme = result.files.find((f) => f.path.endsWith('README.md'))?.content ?? '';
    expect(readme).toContain('`limits` (e2-micro, production)');
    const all = buildProjectProvisionFiles({
      envsRaw: 'qual:app-qual',
      printOnly: true,
      skeleton: withInstances([{ name: 'limits' }]),
    });
    expect(all.files[0]?.content).toContain('limits-valkey');
    expect(all.files.find((f) => f.path.endsWith('README.md'))?.content).toContain('every env');
  });
});

describe('parity', () => {
  it('parses parity args and builds iam scripts', () => {
    const opts = parseParityArgs([
      'iam',
      '--envs',
      'qual:app-qual',
      '--print',
    ]);
    expect(opts.target).toBe('iam');
    const result = buildParityFiles({
      ...opts,
      skeleton: defaultProjectSkeleton(),
    });
    expect(result.files.some((f) => f.path.includes('parity.iam.qual.sh'))).toBe(true);
  });
});

describe('assertClientProjectId', () => {
  it('accepts matching projectId', () => {
    expect(() =>
      assertClientProjectId(
        { options: { projectId: 'app-qual' } } as any,
        'qual',
        { qual: 'app-qual' },
      ),
    ).not.toThrow();
  });

  it('rejects mismatch', () => {
    expect(() =>
      assertClientProjectId(
        { options: { projectId: 'wrong' } } as any,
        'qual',
        { qual: 'app-qual' },
      ),
    ).toThrow(/expects "app-qual"/);
  });
});

describe('syncUsersAcrossProjects', () => {
  it('uses modular admin (getApps/initializeApp/getAuth) and creates missing users', async () => {
    const apps: Array<{ name: string; options: { projectId: string } }> = [];
    const existing = new Map([['old@x.com', { uid: 'u-old' }]]);
    const admin = {
      getApps: () => apps,
      initializeApp: (options: { projectId: string }, name: string) => {
        const app = { name, options };
        apps.push(app);
        return app;
      },
      getAuth: () => ({
        getUserByEmail: async (email: string) => {
          const user = existing.get(email);
          if (!user) throw Object.assign(new Error('missing'), { code: 'auth/user-not-found' });
          return user;
        },
        createUser: async ({ email }: { email: string }) => {
          const user = { uid: `u-${email}` };
          existing.set(email, user);
          return user;
        },
      }),
    };

    const results = await syncUsersAcrossProjects({
      admin: admin as never,
      emails: ['old@x.com', 'new@x.com'],
      targets: [{ name: 'qual', projectId: 'app-qual' }],
    });

    expect(apps).toEqual([{ name: 'sync-app-qual', options: { projectId: 'app-qual' } }]);
    expect(results.map((r: { email: string; created: boolean }) => [r.email, r.created])).toEqual([
      ['old@x.com', false],
      ['new@x.com', true],
    ]);
  });
});
