/**
 * `secrets set` / `secrets status` for isolationMode: 'projects'.
 *
 * Every secret must be listed in multi-env/skeleton.json, so each env gets
 * the same set. Values are read with hidden input (or from stdin) and piped
 * to gcloud — never printed, logged or passed as arguments.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { loadProjectSkeleton, resolveSaId } from './skeleton.mjs';
import { parseProjectEnvs, projectSecretId, usesSecretPrefix } from './provision.mjs';

/**
 * @typedef {(args: string[], input?: string, options?: { capture?: boolean }) => { status: number | null, stderr: string, stdout?: string }} GcloudRunner
 * @typedef {(prompt: string) => Promise<string>} ValueReader
 */

/** @type {GcloudRunner} */
export function runGcloud(args, input, { capture = false } = {}) {
  const result = spawnSync('gcloud', args, {
    input,
    encoding: 'utf8',
    stdio: ['pipe', capture ? 'pipe' : 'ignore', 'pipe'],
  });
  if (result.error) {
    throw new Error(`Could not run gcloud: ${result.error.message}`);
  }
  return { status: result.status, stderr: result.stderr ?? '', stdout: result.stdout ?? '' };
}

/** Value provision writes before the real one is set. */
export const PLACEHOLDER_PREFIX = 'REPLACE_ME_';

/**
 * Ask for a value without echoing it.
 * @param {string} prompt
 * @param {{ input?: NodeJS.ReadStream, output?: NodeJS.WriteStream }} [streams]
 * @returns {Promise<string>}
 */
export function promptHidden(prompt, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input, output, terminal: true });
    let muted = false;
    let answered = false;
    // @ts-expect-error readline has no public hook for masking input
    rl._writeToOutput = (text) => {
      if (!muted) output.write(text);
    };
    // Ctrl-C or Ctrl-D: stop cleanly instead of hanging.
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => {
      if (answered) return;
      output.write('\n');
      reject(new Error('Cancelled. Nothing was written.'));
    });
    rl.question(prompt, (answer) => {
      answered = true;
      output.write('\n');
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

/**
 * gcloud reports a missing secret (or one with no versions) as NOT_FOUND.
 * Anything else (PERMISSION_DENIED, wrong project, network) is a real error.
 * @param {{ status: number | null, stderr: string }} result
 */
export function isNotFound(result) {
  return result.status !== 0 && /NOT_FOUND/.test(result.stderr);
}

/**
 * Last line of gcloud's error, without the "authenticated as" footer.
 * @param {string} stderr
 */
function gcloudError(stderr) {
  return stderr.split('\n').map((line) => line.trim()).filter(Boolean)[0]
    ?.replace(/\s*This command is authenticated as .*$/, '') ?? '';
}

/**
 * Read all of stdin (for piped values).
 * @param {NodeJS.ReadStream} [input]
 * @returns {Promise<string>}
 */
export async function readStdin(input = process.stdin) {
  let data = '';
  input.setEncoding('utf8');
  for await (const chunk of input) data += chunk;
  return data;
}

/**
 * Same normalization skeleton.secrets gets (`smtp-password` → `SMTP_PASSWORD`).
 * @param {string} name
 */
export function normalizeSecretName(name) {
  return String(name).trim().replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
}

/**
 * Drop one trailing newline (from `echo` or a file), keep everything else.
 * @param {string} value
 */
export function normalizeSecretValue(value) {
  return value.replace(/\r?\n$/, '');
}

/**
 * @param {string[]} args
 */
export function parseSecretsArgs(args) {
  const [action, ...rest] = args;
  if (action !== 'set' && action !== 'status') {
    throw new Error(
      'Usage:\n'
        + '  firebase-multi-env secrets set <NAME> --envs name:projectId,... [--only env,...] [--same]\n'
        + '  firebase-multi-env secrets status --envs name:projectId,... [--only env,...]',
    );
  }

  const valueFlags = new Set(['--envs', '--skeleton', '--dir', '--only']);
  const flag = (name) => {
    const idx = rest.indexOf(name);
    return idx >= 0 ? rest[idx + 1] ?? null : null;
  };
  const positionals = rest.filter(
    (arg, i) => !arg.startsWith('--') && !valueFlags.has(rest[i - 1]),
  );

  const envsRaw = flag('--envs');
  if (!envsRaw) {
    throw new Error('Missing --envs. Example: --envs production:my-app-prod,qual:my-app-qual');
  }

  const name = positionals[0] ?? null;
  if (action === 'set' && !name) {
    throw new Error('Missing secret name. Example: firebase-multi-env secrets set SMTP_PASSWORD --envs ...');
  }

  return {
    action,
    name,
    envsRaw,
    skeletonPath: flag('--skeleton') || 'multi-env/skeleton.json',
    targetRoot: flag('--dir') || process.cwd(),
    same: rest.includes('--same'),
    only: (flag('--only') ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  };
}

/**
 * Resolve the envs + naming for a repo. `only` limits the run to some envs.
 * @param {{ envsRaw: string, targetRoot: string, skeletonPath: string, only?: string[] }} options
 */
export function loadSecretsContext({ envsRaw, targetRoot, skeletonPath, only = [] }) {
  const skeleton = loadProjectSkeleton(targetRoot, skeletonPath);
  const all = parseProjectEnvs(envsRaw);
  const unknown = only.filter((name) => !all.some((env) => env.name === name));
  if (unknown.length > 0) {
    throw new Error(
      `--only lists ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not in --envs (${all.map((e) => e.name).join(', ')}).`,
    );
  }
  const envs = all
    .filter((env) => only.length === 0 || only.includes(env.name))
    .map((env) => ({ ...env, saId: resolveSaId(skeleton.runtimeSa.idPattern, env.name) }));
  return { skeleton, envs, prefixed: usesSecretPrefix(skeleton) };
}

/**
 * Fingerprint used to compare values across envs without keeping them around.
 * @param {string} value
 */
function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Groups of env names that hold the same value.
 * @param {Array<{ env: string, value: string }>} entries
 * @returns {string[][]}
 */
export function matchingEnvs(entries) {
  /** @type {Map<string, string[]>} */
  const groups = new Map();
  for (const { env, value } of entries) {
    const key = fingerprint(value);
    groups.set(key, [...(groups.get(key) ?? []), env]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

/**
 * Write one secret to every env. Creates it where missing.
 * @param {object} options
 * @param {string} options.name Secret base name (must be in skeleton.secrets)
 * @param {ReturnType<typeof loadSecretsContext>} options.context
 * @param {ValueReader} options.readValue
 * @param {boolean} [options.same] Ask once and use the value for every env
 * @param {GcloudRunner} [options.run]
 * @param {(line: string) => void} [options.log]
 */
export async function setSecret({
  name,
  context,
  readValue,
  same = false,
  run = runGcloud,
  log = console.log,
}) {
  const { skeleton, envs, prefixed } = context;
  name = normalizeSecretName(name);
  if (!skeleton.secrets.includes(name)) {
    throw new Error(
      `${name} is not in skeleton.secrets. Add it to multi-env/skeleton.json first, so every env gets it.`,
    );
  }

  // Read every value before writing any, so a mistake stops the whole run.
  /** @type {Array<{ env: (typeof envs)[number], value: string }>} */
  const entries = [];
  if (same) {
    const shared = normalizeSecretValue(await readValue(`Value for ${name} (${envs.map((e) => e.name).join(', ')}): `));
    if (!shared) throw new Error('Empty value. Nothing was written.');
    for (const env of envs) entries.push({ env, value: shared });
  } else {
    for (const env of envs) {
      const value = normalizeSecretValue(
        await readValue(`Value for ${name} in ${env.name} (${env.projectId}): `),
      );
      if (!value) {
        throw new Error(`Empty value for ${env.name}. Nothing was written.`);
      }
      entries.push({ env, value });
    }
    const matches = matchingEnvs(entries.map((entry) => ({ env: entry.env.name, value: entry.value })));
    if (matches.length > 0) {
      throw new Error(
        `${matches.map((group) => group.join(' and ')).join('; ')} got the same value for ${name}. `
          + 'Nothing was written. If that is intended, run again with --same.',
      );
    }
  }

  /** @type {Array<{ env: string, projectId: string, secretId: string, created: boolean, accessGranted: boolean }>} */
  const results = [];

  for (const { env, value } of entries) {
    const secretId = projectSecretId(env.name, name, prefixed);
    const described = run(['secrets', 'describe', secretId, `--project=${env.projectId}`]);
    if (described.status !== 0 && !isNotFound(described)) {
      throw new Error(
        `Could not check ${secretId} in ${env.projectId}: ${gcloudError(described.stderr) || `gcloud exited ${described.status}`}`,
      );
    }
    const exists = described.status === 0;
    const write = exists
      ? run(['secrets', 'versions', 'add', secretId, `--project=${env.projectId}`, '--data-file=-'], value)
      : run(
        ['secrets', 'create', secretId, `--project=${env.projectId}`, '--replication-policy=automatic', '--data-file=-'],
        value,
      );
    if (write.status !== 0) {
      throw new Error(
        `Could not write ${secretId} in ${env.projectId}: ${gcloudError(write.stderr) || `gcloud exited ${write.status}`}`,
      );
    }

    const saEmail = `${env.saId}@${env.projectId}.iam.gserviceaccount.com`;
    const grant = run([
      'secrets',
      'add-iam-policy-binding',
      secretId,
      `--project=${env.projectId}`,
      `--member=serviceAccount:${saEmail}`,
      '--role=roles/secretmanager.secretAccessor',
    ]);
    const accessGranted = grant.status === 0;

    log(`${exists ? 'Updated' : 'Created'} ${secretId} in ${env.name} (${env.projectId}).`);
    if (!accessGranted) {
      log(`  Could not give ${saEmail} access. Run provision for ${env.name}, or grant it yourself.`);
    }
    results.push({ env: env.name, projectId: env.projectId, secretId, created: !exists, accessGranted });
  }

  return results;
}

/**
 * Report which skeleton secrets are set in each env (names only, never values).
 * Latest values are read into memory only to spot provision placeholders and
 * envs that share a value; only a hash is kept for the comparison.
 * @param {object} options
 * @param {ReturnType<typeof loadSecretsContext>} options.context
 * @param {GcloudRunner} [options.run]
 * @returns {Array<{
 *   name: string,
 *   envs: Array<{ env: string, projectId: string, secretId: string, state: 'set' | 'placeholder' | 'missing' | 'error', error?: string }>,
 *   sameValue: string[][],
 * }>}
 */
export function secretsStatus({ context, run = runGcloud }) {
  const { skeleton, envs, prefixed } = context;
  return skeleton.secrets.map((name) => {
    /** @type {Array<{ env: string, value: string }>} */
    const values = [];
    const rows = envs.map((env) => {
      const secretId = projectSecretId(env.name, name, prefixed);
      const result = run(
        ['secrets', 'versions', 'access', 'latest', `--secret=${secretId}`, `--project=${env.projectId}`],
        undefined,
        { capture: true },
      );
      const stdout = result.stdout ?? '';
      if (result.status !== 0) {
        return isNotFound(result)
          ? { env: env.name, projectId: env.projectId, secretId, state: /** @type {const} */ ('missing') }
          : {
            env: env.name,
            projectId: env.projectId,
            secretId,
            state: /** @type {const} */ ('error'),
            error: gcloudError(result.stderr) || `gcloud exited ${result.status}`,
          };
      }
      if (stdout.startsWith(PLACEHOLDER_PREFIX)) {
        return { env: env.name, projectId: env.projectId, secretId, state: /** @type {const} */ ('placeholder') };
      }
      values.push({ env: env.name, value: fingerprint(stdout) });
      return { env: env.name, projectId: env.projectId, secretId, state: /** @type {const} */ ('set') };
    });
    return { name, envs: rows, sameValue: matchingEnvs(values) };
  });
}
