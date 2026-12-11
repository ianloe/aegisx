# Prisma 7 Upgrade Guide

## Background

`npm audit` reports 4 high-severity advisories in the Prisma 6.19.3 CLI/toolchain dependency tree (`prisma`, `@prisma/config`, `deepmerge-ts`, and `effect`). Resolving them requires upgrading `prisma` and `@prisma/client` to `7.x`, which is a breaking major version change. This document records the breaking changes affecting AegisX, the upgrade steps, and the verification checklist.

## Breaking Changes Affecting AegisX

1. **`prisma.config.ts` configuration:**
   - Prisma 7 moves datasource connection and migration configuration into `prisma.config.ts` (`defineConfig(...)`) instead of relying solely on `env("DATABASE_URL")` inside `prisma/schema.prisma`.
   - The `migrate` service in `docker-compose.yml` and `docker-entrypoint.sh` must ensure `DATABASE_URL` / `MIGRATION_DATABASE_URL` are resolved consistently by `prisma.config.ts` during `prisma migrate deploy` and `prisma db execute`.
2. **Generated client output and `Dockerfile` copy paths:**
   - Prisma 7's `prisma-client` generator outputs TypeScript/ESM modules to an explicit `output` path rather than implicitly inside `node_modules/@prisma/client`.
   - `Dockerfile` currently copies `/app/node_modules/.prisma` and `/app/node_modules/@prisma/client` into the `runner` stage; those `COPY` directives, `src/lib/prisma.ts`, and `esbuild` bundles (`prisma/seed.ts` and `prisma/reencrypt-secrets.ts`) must be updated if switching to the `prisma-client` generator.
3. **PostgreSQL driver adapter (`@prisma/adapter-pg`):**
   - The Prisma 7 Rust-free client requires passing a driver adapter (`@prisma/adapter-pg` + `pg`) to `new PrismaClient({ adapter })` in `src/lib/prisma.ts`.
4. **Global Prisma CLI in `Dockerfile`:**
   - `Dockerfile` pins `npm install -g prisma@6.19.3` in the `runner` stage. Upgrade this to the matching `7.x` version so `docker-entrypoint.sh` (`migrate` service) runs the same major version as `@prisma/client`.
5. **Typed `Prisma` / `RoleCode` / enum imports:**
   - Verify all imports from `@prisma/client` across `src/` and `prisma/seed.ts` (including `Prisma.InputJsonValue`, `Prisma.JsonNull`, and enum types) compile cleanly under `tsc --noEmit` and `next build`.

## Upgrade Steps

1. Update `prisma` and `@prisma/client` in `package.json` to the target `7.x` release and install `@prisma/adapter-pg` and `pg` (plus `@types/pg` if needed).
2. Add `prisma.config.ts` at the repository root pointing to `prisma/schema.prisma` and `prisma/migrations`.
3. Update `src/lib/prisma.ts` to initialise `PrismaClient` with `@prisma/adapter-pg`.
4. Update `Dockerfile` (`npm install -g prisma@7.x` and any updated client output `COPY` paths) and `docker-entrypoint.sh` if CLI flags change.
5. Regenerate the client (`npx prisma generate`) and update any affected TypeScript imports.

## How to Test

1. **Static & unit checks:**
   - Run `npm audit --omit=dev --audit-level=high` and confirm the 4 Prisma toolchain advisories are resolved.
   - Run `npm run lint`, `npm test`, and `npm run build`.
2. **Fresh volume test:**
   - Start with `docker compose down -v && docker compose up --build -d` and verify `migrate` completes (`prisma migrate deploy`, `seed.cjs`, `ALTER ROLE aegisx_app`) and `app` passes `/api/health`.
3. **Upgrade volume test:**
   - Start from a `postgres_data` volume created on Prisma 6 (`04789b8`), run `docker compose up --build -d`, and verify migrations apply cleanly with no data loss, stored TOTP secrets / AI keys / alert webhooks still decrypt, and `GET /api/audit?verify=true` reports `valid: true`.
