# Contributing

Thanks for helping. Bug reports, fixes and docs improvements are all welcome.

## Reporting issues

Open an issue with what you ran, what you expected and what happened. For security problems, don't open an issue; follow [`SECURITY.md`](./SECURITY.md).

## Setup

```bash
git clone https://github.com/yaboijams/firebase-multi-env.git
cd firebase-multi-env
npm install
npm run build
npm test
```

To try a local build in another project:

```bash
npm run build && npm link
# in your app
npm link firebase-multi-env
```

## Layout

```text
src/        runtime, server, functions, http and client entry points
bin/        the CLI (init, doctor, provision, parity, sync-users, grant-env, secrets)
eslint/     ESLint plugin rules
templates/  files that init copies into a project
test/       Vitest tests
```

## Pull requests

- Add or update tests for any change in behavior.
- Keep examples generic (`my-app`, `you@example.com`), never real projects or people.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for the pull request title, since it becomes the squash commit.

## Releases

Releases are automatic. When a pull request is merged into `main`, [semantic-release](https://semantic-release.org/) reads the commit and publishes to npm:

| Commit type | Release |
|---|---|
| `fix:` | Patch |
| `feat:` | Minor |
| `feat!:` or a `BREAKING CHANGE:` footer | Major |
| `docs:`, `test:`, `chore:` and others | None |
