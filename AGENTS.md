# AGENTS.md — `ddvnguyen/moct`

Local verification and git hook setup matching `.github/workflows/ci.yml`.

## Git Hooks (`lefthook`)

Install the repo's pre-commit and pre-push hooks after installing dependencies:

```bash
pnpm install --frozen-lockfile
pnpm exec lefthook install
```

- `pre-commit` (`lefthook.yml`): runs staged Biome (`biome check --write --no-errors-on-unmatched`), `shellcheck -S warning` on `*.sh`, and `actionlint` on `.github/workflows/*.{yml,yaml}`.
- `pre-push`: runs `pnpm run typecheck`.

## Local Verification (mirrors CI job `ci`)

Run the same checks as `.github/workflows/ci.yml`:

```bash
pnpm install --frozen-lockfile
pnpm run lint
pnpm run format:check
pnpm run lint:shell
pnpm run lint:workflows
pnpm run typecheck
pnpm run build
pnpm run test
```

## Notes

- **Biome** (`biome.json`): excludes `dist/`, `node_modules/`, and `.parity-pin/`; markdown formatting is disabled. Use `pnpm run lint:fix` to auto-fix lint and format issues.
- **ShellCheck**: requires the `shellcheck` binary on `PATH` and checks every tracked `*.sh` file with `-S warning`.
- **actionlint** (`.github/actionlint.yaml`): requires the `actionlint` binary on `PATH` (custom self-hosted runner labels `prod` and `clouds` are configured).
- **CI job name**: the job name `ci` in `.github/workflows/ci.yml` is required by branch protection on `main` and `integration` — do not rename it.
- **Service suites**: CI also runs `npm ci && npm test` inside `services/gh-mcp-proxy`, `services/mmx-mcp`, `services/termix-mcp-proxy`, `services/dsh-mcp-proxy`, and `services/all-mcp-gateway`.
