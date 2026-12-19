/**
 * `secrets set` / `secrets status` for isolationMode: 'projects'.
 *
 * Every secret must be listed in multi-env/skeleton.json, so each env gets
 * the same set. Values are read with hidden input (or from stdin) and piped
 * to gcloud — never printed, logged or passed as arguments.
 */

import { spawnSync } from 'node:child_process';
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
  return new Promise((resolve) => {
    const rl = createInterface({ input, output, terminal: true });
    let muted = false;
    // @ts-expect-error readline has no public hook for masking input
    rl._writeToOutput = (text) => {
      if (!muted) output.write(text);
    };
    rl.question(prompt, (answer) => {
      output.write('\n');
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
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
        + '  firebase-multi-env secrets set <NAME> --envs name:projectId,... [--same]\n'
        + '  firebase-multi-env secrets status --envs name:projectId,...',
    );
  }

  const valueFlags = new Set(['--envs', '--skeleton', '--dir']);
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
  };
}

/**
 * Resolve the envs + naming for a repo.
 * @param {{ envsRaw: string, targetRoot: string, skeletonPath: string }} options
 */
export function loadSecretsContext({ envsRaw, targetRoot, skeletonPath }) {
  const skeleton = loadProjectSkeleton(targetRoot, skeletonPath);
  const envs = parseProjectEnvs(envsRaw).map((env) => ({
    ...env,
    saId: resolveSaId(skeleton.runtimeSa.idPattern, env.name),
  }));
  return { skeleton, envs, prefixed: usesSecretPrefix(skeleton) };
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
  if (!skeleton.secrets.includes(name)) {
    throw new Error(
      `${name} is not in skeleton.secrets. Add it to multi-env/skeleton.json first, so every env gets it.`,
    );
  }

  let shared = null;
  if (same) {
    shared = normalizeSecretValue(await readValue(`Value for ${name} (all envs): `));
    if (!shared) throw new Error('Empty value. Nothing was written.');
  }

  /** @type {Array<{ env: string, projectId: string, secretId: string, created: boolean, accessGranted: boolean }>} */
  const results = [];

  for (const env of envs) {
    const secretId = projectSecretId(env.name, name, prefixed);
    const value = shared ?? normalizeSecretValue(
      await readValue(`Value for ${name} in ${env.name} (${env.projectId}): `),
    );
    if (!value) {
      throw new Error(`Empty value for ${env.name}. Stopped before writing it.`);
    }

    const exists = run(['secrets', 'describe', secretId, `--project=${env.projectId}`]).status === 0;
    const write = exists
      ? run(['secrets', 'versions', 'add', secretId, `--project=${env.projectId}`, '--data-file=-'], value)
      : run(
        ['secrets', 'create', secretId, `--project=${env.projectId}`, '--replication-policy=automatic', '--data-file=-'],
        value,
      );
    if (write.status !== 0) {
      throw new Error(
        `Could not write ${secretId} in ${env.projectId}: ${write.stderr.trim() || `gcloud exited ${write.status}`}`,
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
 * The latest value is read into memory only to spot provision placeholders.
 * @param {object} options
 * @param {ReturnType<typeof loadSecretsContext>} options.context
 * @param {GcloudRunner} [options.run]
 * @returns {Array<{ name: string, envs: Array<{ env: string, projectId: string, secretId: string, state: 'set' | 'placeholder' | 'missing' }> }>}
 */
export function secretsStatus({ context, run = runGcloud }) {
  const { skeleton, envs, prefixed } = context;
  return skeleton.secrets.map((name) => ({
    name,
    envs: envs.map((env) => {
      const secretId = projectSecretId(env.name, name, prefixed);
      const result = run(
        ['secrets', 'versions', 'access', 'latest', `--secret=${secretId}`, `--project=${env.projectId}`],
        undefined,
        { capture: true },
      );
      const state = result.status !== 0
        ? 'missing'
        : (result.stdout ?? '').startsWith(PLACEHOLDER_PREFIX) ? 'placeholder' : 'set';
      return { env: env.name, projectId: env.projectId, secretId, state };
    }),
  }));
}
