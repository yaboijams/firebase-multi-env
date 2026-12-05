import { afterEach, describe, expect, it } from 'vitest';
import { createEnvRuntime } from '../../src/core/runtime.js';
import { authContext } from '../helpers.js';

const projectsConfig = {
  isolationMode: 'projects' as const,
  pinned: true,
  pinnedEnvironment: 'qual' as const,
  environments: {
    production: {
      projectId: 'app-prod',
      origins: ['https://app-prod.web.app'],
    },
    qual: {
      projectId: 'app-qual',
      origins: ['https://app-qual.web.app'],
    },
  },
};

describe('projects isolation mode', () => {
  afterEach(() => {
    delete process.env.GCLOUD_PROJECT;
    delete process.env.GCP_PROJECT;
    delete process.env.K_SERVICE;
  });

  it('resolves pinned project env and sets projectId on RuntimeEnv', () => {
    process.env.GCLOUD_PROJECT = 'app-qual';
    const runtime = createEnvRuntime(projectsConfig);
    const env = runtime.resolveRequestEnv(undefined, authContext({
      origin: 'https://app-qual.web.app',
      uid: 'user-1',
    }));

    expect(env).toEqual({
      appEnv: 'qual',
      firestoreDatabaseId: '(default)',
      firestoreEnvTag: 'qual',
      projectId: 'app-qual',
    });
  });

  it('refuses resolve when process project does not match env projectId', () => {
    process.env.GCLOUD_PROJECT = 'app-prod';
    const runtime = createEnvRuntime({
      ...projectsConfig,
      // avoid cloud assert at normalize — not setting K_SERVICE
    });

    try {
      runtime.resolveRequestEnv(undefined, authContext({
        origin: 'https://app-qual.web.app',
        uid: 'user-1',
      }));
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({
        code: 'failed-precondition',
        message: expect.stringContaining('app-qual'),
      });
    }
  });

  describe('allowNativeClients', () => {
    const nativeConfig = { ...projectsConfig, allowNativeClients: true };
    const nativeContext = (aud?: string) => ({
      auth: { uid: 'user-1', token: aud ? { aud } : {} },
    });

    it('still rejects missing Origin by default', () => {
      const runtime = createEnvRuntime(projectsConfig);
      expect(() => runtime.resolveRequestEnv(undefined, nativeContext('app-qual')))
        .toThrow(/Missing Origin/);
    });

    it('accepts a token issued for the pinned project', () => {
      const runtime = createEnvRuntime(nativeConfig);
      const env = runtime.resolveRequestEnv(undefined, nativeContext('app-qual'));
      expect(env).toMatchObject({ appEnv: 'qual', projectId: 'app-qual' });
    });

    it('rejects origin-less requests without auth', () => {
      const runtime = createEnvRuntime(nativeConfig);
      try {
        runtime.resolveRequestEnv(undefined, {});
        expect.unreachable();
      } catch (error) {
        expect(error).toMatchObject({ code: 'unauthenticated' });
      }
    });

    it('rejects tokens issued for another project', () => {
      const runtime = createEnvRuntime(nativeConfig);
      for (const context of [nativeContext('app-prod'), nativeContext()]) {
        try {
          runtime.resolveRequestEnv(undefined, context);
          expect.unreachable();
        } catch (error) {
          expect(error).toMatchObject({ code: 'permission-denied' });
        }
      }
    });

    it('rejects a client hint for another env', () => {
      const runtime = createEnvRuntime(nativeConfig);
      expect(() => runtime.resolveRequestEnv('production', nativeContext('app-qual')))
        .toThrow(/pinned to "qual"/);
    });

    it('still rejects unrecognized hosted origins', () => {
      const runtime = createEnvRuntime(nativeConfig);
      expect(() => runtime.resolveRequestEnv(undefined, {
        ...nativeContext('app-qual'),
        rawRequest: { headers: { origin: 'https://evil.example.com' } },
      })).toThrow(/Unrecognized Origin/);
    });
  });
});
