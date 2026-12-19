import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isNotFound,
  loadSecretsContext,
  matchingEnvs,
  normalizeSecretName,
  normalizeSecretValue,
  parseSecretsArgs,
  promptHidden,
  readStdin,
  secretsStatus,
  setSecret,
} from '../../bin/lib/secrets.mjs';
import {
  buildProjectProvisionFiles,
  projectSecretId,
  usesSecretPrefix,
} from '../../bin/lib/provision.mjs';
import { buildParityFiles } from '../../bin/lib/parity.mjs';
import { defaultProjectSkeleton, validateProjectSkeleton } from '../../bin/lib/skeleton.mjs';

const ENVS = 'production:app-prod,qual:app-qual';
const roots: string[] = [];

function makeRepo({
  secrets = ['SMTP_PASSWORD'],
  secretNaming,
}: {
  secrets?: string[];
  secretNaming?: string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fme-secrets-'));
  roots.push(root);
  mkdirSync(join(root, 'multi-env'), { recursive: true });
  writeFileSync(
    join(root, 'multi-env', 'skeleton.json'),
    JSON.stringify({ ...defaultProjectSkeleton(), secrets, ...(secretNaming ? { secretNaming } : {}) }),
  );
  return root;
}

function context(root: string) {
  return loadSecretsContext({ envsRaw: ENVS, targetRoot: root, skeletonPath: 'multi-env/skeleton.json' });
}

type Call = { args: string[]; input?: string };

const DENIED =
  'ERROR: (gcloud.secrets.describe) PERMISSION_DENIED: Permission denied on resource project app-prod. This command is authenticated as me@example.com which is the active account.';

function fakeGcloud(
  existing: Set<string>,
  { failWrite = false, failGrant = false, values = {} as Record<string, string>, denied = new Set<string>() } = {},
) {
  const calls: Call[] = [];
  const run = (args: string[], input?: string) => {
    calls.push({ args, input });
    const project = args.find((a) => a.startsWith('--project='))!.slice('--project='.length);
    if (denied.has(project) && (args[1] === 'describe' || args[2] === 'access')) {
      return { status: 1, stderr: DENIED, stdout: '' };
    }
    if (args[1] === 'describe') {
      return existing.has(`${project}/${args[2]}`)
        ? { status: 0, stderr: '' }
        : { status: 1, stderr: 'ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret not found.' };
    }
    if (args[1] === 'versions' && args[2] === 'access') {
      const id = args.find((a) => a.startsWith('--secret='))!.slice('--secret='.length);
      const key = `${project}/${id}`;
      return existing.has(key)
        ? { status: 0, stderr: '', stdout: values[key] ?? 'real-value' }
        : { status: 1, stderr: 'ERROR: NOT_FOUND: Secret not found or has no versions.', stdout: '' };
    }
    if (args[1] === 'add-iam-policy-binding') {
      return { status: failGrant ? 1 : 0, stderr: failGrant ? 'no SA' : '' };
    }
    if (failWrite) return { status: 1, stderr: 'PERMISSION_DENIED' };
    return { status: 0, stderr: '' };
  };
  return { run, calls };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('secret naming in projects mode', () => {
  it('defaults to prefix-NAME, matching secretResourceId in app code', () => {
    const root = makeRepo();
    expect(context(root).prefixed).toBe(true);
    expect(projectSecretId('production', 'SMTP_PASSWORD', true)).toBe('prod-SMTP_PASSWORD');
    expect(validateProjectSkeleton(defaultProjectSkeleton()).secretNaming).toBe('prefixed');
  });

  it('uses the bare name with secretNaming plain', () => {
    const root = makeRepo({ secretNaming: 'plain' });
    expect(context(root).prefixed).toBe(false);
    expect(projectSecretId('production', 'SMTP_PASSWORD', false)).toBe('SMTP_PASSWORD');
    expect(usesSecretPrefix(validateProjectSkeleton({ ...defaultProjectSkeleton(), secretNaming: 'plain' }))).toBe(false);
  });

  it('rejects unknown secretNaming', () => {
    expect(() =>
      validateProjectSkeleton({ ...defaultProjectSkeleton(), secretNaming: 'auto' }),
    ).toThrow(/secretNaming/);
  });

  it('provision and parity scripts follow the naming', () => {
    const prefixed = buildProjectProvisionFiles({ envsRaw: ENVS, targetRoot: makeRepo(), printOnly: true });
    const prod = prefixed.files.find((f) => f.path.endsWith('provision.production.sh'))!.content;
    expect(prod).toContain('SECRET_ID="prod-SMTP_PASSWORD"');

    const parity = buildParityFiles({
      envsRaw: ENVS,
      targetRoot: makeRepo({ secretNaming: 'plain' }),
      target: 'iam',
      printOnly: true,
    });
    const qual = parity.files.find((f) => f.path.endsWith('parity.iam.qual.sh'))!.content;
    expect(qual).toContain('SECRET_ID="SMTP_PASSWORD"');
    expect(qual).not.toContain('qual-SMTP_PASSWORD');
  });
});

describe('parseSecretsArgs', () => {
  it('parses set with flags in any order', () => {
    expect(parseSecretsArgs(['set', '--envs', ENVS, 'SMTP_PASSWORD', '--same'])).toMatchObject({
      action: 'set',
      name: 'SMTP_PASSWORD',
      envsRaw: ENVS,
      same: true,
      skeletonPath: 'multi-env/skeleton.json',
    });
  });

  it('parses status and custom paths', () => {
    expect(parseSecretsArgs(['status', '--envs', ENVS, '--skeleton', 's.json', '--dir', '/repo'])).toMatchObject({
      action: 'status',
      name: null,
      skeletonPath: 's.json',
      targetRoot: '/repo',
      same: false,
    });
  });

  it('parses --only', () => {
    expect(parseSecretsArgs(['set', 'X', '--envs', ENVS, '--only', 'qual, cert']).only).toEqual(['qual', 'cert']);
    expect(parseSecretsArgs(['status', '--envs', ENVS]).only).toEqual([]);
  });

  it('rejects bad input', () => {
    expect(() => parseSecretsArgs([])).toThrow(/Usage/);
    expect(() => parseSecretsArgs(['set', 'X'])).toThrow(/--envs/);
    expect(() => parseSecretsArgs(['set', '--envs', ENVS])).toThrow(/secret name/);
  });
});

describe('--only', () => {
  it('limits the envs', () => {
    const root = makeRepo();
    const ctx = loadSecretsContext({ envsRaw: ENVS, targetRoot: root, skeletonPath: 'multi-env/skeleton.json', only: ['qual'] });
    expect(ctx.envs.map((e) => e.name)).toEqual(['qual']);
    expect(ctx.envs[0].saId).toBe('fn-qual');
  });

  it('rejects envs that are not in --envs', () => {
    const root = makeRepo();
    expect(() =>
      loadSecretsContext({ envsRaw: ENVS, targetRoot: root, skeletonPath: 'multi-env/skeleton.json', only: ['cert', 'qual'] }),
    ).toThrow(/--only lists cert, which is not in --envs \(production, qual\)/);
    expect(() =>
      loadSecretsContext({ envsRaw: ENVS, targetRoot: root, skeletonPath: 'multi-env/skeleton.json', only: ['a', 'b'] }),
    ).toThrow(/a, b, which are not/);
  });

  it('writes only the chosen env', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set());
    const ctx = loadSecretsContext({ envsRaw: ENVS, targetRoot: root, skeletonPath: 'multi-env/skeleton.json', only: ['qual'] });
    await setSecret({ name: 'SMTP_PASSWORD', context: ctx, readValue: async () => 'q', run, log: () => {} });
    expect(calls.every((c) => c.args.includes('--project=app-qual'))).toBe(true);
  });
});

describe('gcloud errors', () => {
  it('stops on permission errors instead of trying to create the secret', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set(), { denied: new Set(['app-prod']) });
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => 'v', same: true, run, log: () => {} }),
    ).rejects.toThrow(/Could not check prod-SMTP_PASSWORD in app-prod: .*PERMISSION_DENIED: Permission denied on resource project app-prod\.$/);
    expect(calls.some((c) => c.args[1] === 'create')).toBe(false);
  });

  it('shows permission errors in status as could-not-check, not missing', () => {
    const root = makeRepo();
    const { run } = fakeGcloud(new Set(['app-qual/qual-SMTP_PASSWORD']), { denied: new Set(['app-prod']) });
    const [row] = secretsStatus({ context: context(root), run });
    expect(row.envs[0]).toMatchObject({ env: 'production', state: 'error' });
    expect(row.envs[0].error).toMatch(/^ERROR: .*PERMISSION_DENIED.*app-prod\.$/);
    expect(row.envs[1]).toMatchObject({ env: 'qual', state: 'set' });
  });

  it('isNotFound only matches NOT_FOUND failures', () => {
    expect(isNotFound({ status: 1, stderr: 'NOT_FOUND: x' })).toBe(true);
    expect(isNotFound({ status: 1, stderr: 'PERMISSION_DENIED' })).toBe(false);
    expect(isNotFound({ status: 0, stderr: 'NOT_FOUND' })).toBe(false);
  });
});

describe('secret names', () => {
  it('normalizes names the way skeleton.secrets does', async () => {
    expect(normalizeSecretName(' smtp-password ')).toBe('SMTP_PASSWORD');
    const root = makeRepo();
    const { run } = fakeGcloud(new Set());
    const results = await setSecret({
      name: 'smtp_password',
      context: context(root),
      readValue: async () => 'v',
      same: true,
      run,
      log: () => {},
    });
    expect(results.map((r) => r.secretId)).toEqual(['prod-SMTP_PASSWORD', 'qual-SMTP_PASSWORD']);
  });
});

describe('matchingEnvs', () => {
  it('groups envs that share a value', () => {
    expect(
      matchingEnvs([
        { env: 'production', value: 'a' },
        { env: 'qual', value: 'b' },
        { env: 'cert', value: 'a' },
      ]),
    ).toEqual([['production', 'cert']]);
    expect(matchingEnvs([{ env: 'production', value: 'a' }, { env: 'qual', value: 'b' }])).toEqual([]);
  });
});

describe('setSecret', () => {
  it('refuses the same value in several envs without --same, before writing anything', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set());
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => 'copied\n', run, log: () => {} }),
    ).rejects.toThrow(/production and qual got the same value for SMTP_PASSWORD\. Nothing was written\. .*--same/);
    expect(calls).toHaveLength(0);
  });

  it('checks every value before the first write', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set());
    const answers = ['prod-value', ''];
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => answers.shift()!, run, log: () => {} }),
    ).rejects.toThrow(/Empty value for qual\. Nothing was written/);
    expect(calls).toHaveLength(0);
  });

  it('creates missing secrets, updates existing ones and pipes values on stdin', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set(['app-prod/prod-SMTP_PASSWORD']));
    const values: Record<string, string> = { production: 'prod-pass\n', qual: 'qual-pass' };
    const prompts: string[] = [];
    const log: string[] = [];

    const results = await setSecret({
      name: 'SMTP_PASSWORD',
      context: context(root),
      readValue: async (prompt) => {
        prompts.push(prompt);
        return prompt.includes('production') ? values.production : values.qual;
      },
      run,
      log: (line) => log.push(line),
    });

    expect(prompts).toHaveLength(2);
    expect(results).toEqual([
      { env: 'production', projectId: 'app-prod', secretId: 'prod-SMTP_PASSWORD', created: false, accessGranted: true },
      { env: 'qual', projectId: 'app-qual', secretId: 'qual-SMTP_PASSWORD', created: true, accessGranted: true },
    ]);

    const add = calls.find((c) => c.args[1] === 'versions' && c.args[2] === 'add')!;
    expect(add.args).toContain('--project=app-prod');
    expect(add.input).toBe('prod-pass');
    const create = calls.find((c) => c.args[1] === 'create')!;
    expect(create.args).toContain('--project=app-qual');
    expect(create.input).toBe('qual-pass');

    // Values never appear in arguments or log output.
    const everything = [...calls.flatMap((c) => c.args), ...log].join(' ');
    expect(everything).not.toContain('prod-pass');
    expect(everything).not.toContain('qual-pass');

    const grant = calls.find((c) => c.args[1] === 'add-iam-policy-binding')!;
    expect(grant.args).toContain('--member=serviceAccount:fn-prod@app-prod.iam.gserviceaccount.com');
  });

  it('asks once with --same', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set());
    let asked = 0;
    await setSecret({
      name: 'SMTP_PASSWORD',
      context: context(root),
      readValue: async () => {
        asked += 1;
        return 'shared';
      },
      same: true,
      run,
      log: () => {},
    });
    expect(asked).toBe(1);
    expect(calls.filter((c) => c.args[1] === 'create').map((c) => c.input)).toEqual(['shared', 'shared']);
  });

  it('refuses secrets missing from the skeleton', async () => {
    const root = makeRepo({ secrets: ['OTHER'] });
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => 'x', log: () => {} }),
    ).rejects.toThrow(/not in skeleton.secrets/);
  });

  it('refuses empty values before writing', async () => {
    const root = makeRepo();
    const { run, calls } = fakeGcloud(new Set());
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => '\n', run, log: () => {} }),
    ).rejects.toThrow(/Empty value for production/);
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => '', same: true, run, log: () => {} }),
    ).rejects.toThrow(/Empty value/);
    expect(calls).toHaveLength(0);
  });

  it('reports write failures and missing access', async () => {
    const root = makeRepo();
    const failing = fakeGcloud(new Set(), { failWrite: true });
    await expect(
      setSecret({ name: 'SMTP_PASSWORD', context: context(root), readValue: async () => 'v', same: true, run: failing.run, log: () => {} }),
    ).rejects.toThrow(/Could not write prod-SMTP_PASSWORD in app-prod: PERMISSION_DENIED/);

    const noGrant = fakeGcloud(new Set(), { failGrant: true });
    const log: string[] = [];
    const results = await setSecret({
      name: 'SMTP_PASSWORD',
      context: context(root),
      readValue: async () => 'v',
      same: true,
      run: noGrant.run,
      log: (line) => log.push(line),
    });
    expect(results.every((r) => !r.accessGranted)).toBe(true);
    expect(log.join('\n')).toMatch(/Could not give fn-prod@app-prod/);
  });
});

describe('secretsStatus', () => {
  it('reports set, placeholder and missing per env', () => {
    const root = makeRepo({ secrets: ['SMTP_PASSWORD', 'API_KEY'], secretNaming: 'plain' });
    const { run } = fakeGcloud(
      new Set(['app-prod/SMTP_PASSWORD', 'app-qual/SMTP_PASSWORD', 'app-prod/API_KEY']),
      { values: { 'app-qual/SMTP_PASSWORD': 'REPLACE_ME_SMTP_PASSWORD' } },
    );
    expect(secretsStatus({ context: context(root), run })).toEqual([
      {
        name: 'SMTP_PASSWORD',
        envs: [
          { env: 'production', projectId: 'app-prod', secretId: 'SMTP_PASSWORD', state: 'set' },
          { env: 'qual', projectId: 'app-qual', secretId: 'SMTP_PASSWORD', state: 'placeholder' },
        ],
        sameValue: [],
      },
      {
        name: 'API_KEY',
        envs: [
          { env: 'production', projectId: 'app-prod', secretId: 'API_KEY', state: 'set' },
          { env: 'qual', projectId: 'app-qual', secretId: 'API_KEY', state: 'missing' },
        ],
        sameValue: [],
      },
    ]);
  });

  it('flags envs holding the same value without returning it', () => {
    const root = makeRepo({ secrets: ['VERTEBR_API_KEY'] });
    const { run } = fakeGcloud(
      new Set(['app-prod/prod-VERTEBR_API_KEY', 'app-qual/qual-VERTEBR_API_KEY']),
      { values: { 'app-prod/prod-VERTEBR_API_KEY': 'prod-key', 'app-qual/qual-VERTEBR_API_KEY': 'prod-key' } },
    );
    const [row] = secretsStatus({ context: context(root), run });
    expect(row.sameValue).toEqual([['production', 'qual']]);
    expect(JSON.stringify(row)).not.toContain('prod-key');
  });
});

describe('input helpers', () => {
  it('drops one trailing newline only', () => {
    expect(normalizeSecretValue('abc\n')).toBe('abc');
    expect(normalizeSecretValue('abc\r\n')).toBe('abc');
    expect(normalizeSecretValue('a\nb\n\n')).toBe('a\nb\n');
  });

  it('reads piped stdin', async () => {
    const input = new PassThrough();
    const done = readStdin(input as unknown as NodeJS.ReadStream);
    input.end('piped-value\n');
    expect(await done).toBe('piped-value\n');
  });

  it('prompts without echoing what is typed', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = '';
    output.on('data', (chunk) => {
      shown += chunk.toString();
    });
    const answer = promptHidden('Value: ', {
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    });
    input.write('hunter2\n');
    expect(await answer).toBe('hunter2');
    expect(shown).toContain('Value: ');
    expect(shown).not.toContain('hunter2');
  });

  it('cancels on Ctrl-C or Ctrl-D instead of hanging', async () => {
    for (const key of ['\u0003', '\u0004']) {
      const input = new PassThrough();
      const output = new PassThrough();
      const answer = promptHidden('Value: ', {
        input: input as unknown as NodeJS.ReadStream,
        output: output as unknown as NodeJS.WriteStream,
      });
      input.write(key);
      await expect(answer).rejects.toThrow(/Cancelled\. Nothing was written/);
    }
  });
});
