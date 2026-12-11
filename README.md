# bp-service-template

Starting point for every Bar Praza service. Express 5 on `@barpraza/service-kit`, MySQL 8.4, tests on real containers. Node 22, ESM, pnpm.

## Start a new service

1. On GitHub choose **Use this template** and create `bp-<name>`.
2. `sh scripts/init.sh bp-<name>` renames the package to `@barpraza/bp-<name>`, sets `SERVICE_NAME`, `DB_NAME` and `DB_USER` in `.env.example`, and writes `openapi.link` with the path of the service contract in `@barpraza/contracts`.
3. Copy `.env.example` to `.env`. The DB password is read from the Docker secret `db_password` (`make secrets` in bp-platform writes the dev ones).

## Layout

| Folder               | Holds                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/domain`         | Entities and rules, no framework code.                                                                                                                         |
| `src/application`    | Use cases.                                                                                                                                                     |
| `src/infrastructure` | MySQL repositories and other adapters.                                                                                                                         |
| `src/http`           | Routes. `GET /v1/ping` is the sample.                                                                                                                          |
| `src/ports`          | Interfaces the use cases need (mailer, storage…).                                                                                                              |
| `src/consumers`      | RabbitMQ event consumers.                                                                                                                                      |
| `migrations`         | `NNNN_name.sql` and `down/NNNN_name.down.sql`. `0001_init.sql` has the `outbox` and `inbox` tables, `0002_idempotency_keys.sql` the table `idempotent()` uses. |

`src/main.ts` loads the config, creates the pool, calls `createService()` through `buildApp()` and listens for shutdown. `/healthz`, `/api/health-check` and `/readyz` come from service-kit; `/readyz` answers 503 when MySQL or RabbitMQ does not answer. Wrap a POST route in `idempotent(pool, scope, handler)` to make it safe to retry with an `Idempotency-Key`.

## Registry

`@barpraza/*` packages come from Verdaccio (`.npmrc`). Start it with `docker compose up -d verdaccio` in bp-platform.

## Run the tests (Docker only)

```bash
sh scripts/docker-test.sh "pnpm coverage"
```

The script joins the bp-platform network to reach Verdaccio, mounts the Docker socket for Testcontainers and runs install and the command in `node:22-alpine`. Coverage must stay at 98%.

## Build the image

```bash
docker build --target runtime -t bp-<name> .
docker build --target dev -t bp-<name>-dev .
```

`dev` runs `tsx watch` for hot reload with the repo bind-mounted. `runtime` runs as user `node`, has a `HEALTHCHECK` on `/readyz` and contains no `.env`. The registry defaults to `http://host.docker.internal:4873`; override with `--build-arg NPM_REGISTRY=...`.

## CI

`.github/workflows/ci.yml` calls the shared `service-ci.yml` of bp-platform on every pull request and push to `dev` and `main`. It needs the repo secret `BP_READ_TOKEN` (read access to bp-platform and bp-shared). The gate runs `pnpm lint`, `pnpm typecheck`, `pnpm format:check` and `pnpm test:ci`, the contract diff and the image checks. See docs/ci.md in bp-platform. Run the same scripts in Docker with `sh scripts/docker-test.sh "pnpm test:ci"`.

## Open points

- `GET /v1/ping` is not in `@barpraza/contracts`, so the sample test does not call `expectMatchesOpenApi`. A real route must be in the service OpenAPI file and checked in its test.
