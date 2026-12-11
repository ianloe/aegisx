<p align="center">
  <img src="public/aegis-logo.png" alt="Aegis AI Governance Platform" width="380" />
</p>

# Aegis: AI Governance Platform

An evidence-based enterprise AI governance and agent appraisal web application operationalising **FRAME** and **AAEF** (by Ian Loe, Tactics Solutions, licensed under Creative Commons BY-NC 4.0).

- **FRAME** provides the enterprise governance envelope across five dimensions: **Focus**, **Roles**, **Authority**, **Metrics**, and **Evaluation**.
- **AAEF (AI Agent Evaluation Framework)** evaluates AI agents inside that envelope across **Task Competence**, **Judgement Quality**, **Boundary Adherence** (binary), **Collaboration Effectiveness**, and **Improvement Trajectory**, assigning one of four performance profiles: **Operational**, **Developing**, **Restricted**, or **Under Review**.
- **User Manual**: Available in-app at `/manual` and in [docs/USER_MANUAL.md](docs/USER_MANUAL.md).
- **Online Training Portal & Facilitator Guides**: Interactive role-based labs, progress tracker, knowledge check quiz, and Trainer Guide Mode in-app at `/learn`, plus printable [Participant Workbook](docs/TRAINING_PARTICIPANT_WORKBOOK.md) and [Trainer Guide](docs/TRAINER_GUIDE.md).

[![ianloe/aegisx, explained in a one-minute video](https://gitdiagram.com/api/video/file?username=ianloe&repo=aegisx&format=poster)](https://gitdiagram.com/ianloe/aegisx/video)

---

## Key Capabilities & Integrations

- **API Telemetry & Runtime Ingestion (`/integrations`, `POST /api/telemetry/ingest`, `POST /api/telemetry/pydantic`, `POST /api/telemetry/mcp-a2a`)**: Issue scoped Bearer API keys (`aegis_...`) for production AI agents, AI gateways, and orchestration pipelines to stream live execution telemetry (token usage, inference cost, latency, boundary breaches, and `GUARDRAIL_EVENT` blocks for prompt injection, PII leaks, or toxicity). Includes native support for **PydanticAI** run payloads, **Pydantic Logfire OTLP** (`resourceSpans` / OpenTelemetry) batches, and **MCP / A2A** runtime call validation. Breaches automatically log governance incidents, re-evaluate AAEF profiles, restrict/suspend runtime gates, and trigger alert rules.
- **Runtime Kill-Switch, AI-BOM & MCP / A2A Trust Graph (`/assurance`, `GET /api/assets/[id]/gate`)**: Enforce a live circuit-breaker (`ALLOW`, `RESTRICTED`, `SUSPENDED`) polled by production agents, maintain an **AI Bill of Materials (AI-BOM)** (models, prompts, MCP servers, tools, guardrails), govern **MCP** tool scopes & HITL requirements, and enforce **A2A** peer trust links and max delegation hop depth.
- **Data Lineage, Red-Team Evals, Exceptions & Regulatory Timers (`/assurance`)**: Map RAG and training data repositories with PII/sensitivity classification, record Red-Team & benchmark eval scorecards, issue time-bound **Policy Exceptions / Waivers**, log **Acceptable AI Use Policy (AUP)** & training attestations, attach **PDPC 72-hour / EU AI Act / MAS TRM** statutory incident timers, and enforce **FinOps** quarterly spend caps (`BUDGET_ALERT` at 80% / 100%).
- **Shadow AI Discovery & Visibility (`/shadow-ai`, `POST /api/discovery/ingest`)**: Capture unregistered AI services from **SASE/SWG** traffic, **DNS** resolver logs, **IdP/OAuth** grants, **Cloud**, and **Expense** feeds. Matches domains against a built-in AI provider catalogue, triggers `SHADOW_AI_DETECTED` alerts, and lets Governance Officers **Promote** candidates into the AI Asset Register, **Block**, or **Dismiss** them.
- **Messaging & Alert Integrations (`/integrations`, `/admin`)**: Configure event-driven governance alerts across **In-App Bell**, **Webhook (Slack / Microsoft Teams)**, and **Telegram Bot** (`sendMessage` via Bot Token and Chat ID) for events such as AAEF profile downgrades, boundary breaches, risk appetite breaches, and overdue appraisals.
- **BYO-AI Governance Insights (`/admin`, `/api/ai/insights`)**: Connect your own **OpenRouter**, **Google Gemini**, **Anthropic Claude**, **OpenAI**, or **Custom OpenAI-Compatible** (Ollama, LiteLLM, vLLM) model in Admin Config to generate live AI briefings across the Executive Dashboard (`/`), Shadow AI (`/shadow-ai`), and Assurance (`/assurance`).
- **FRAME & AAEF Operationalisation**: Conduct structured FRAME maturity assessments (0 to 4 rubrics), run AAEF appraisal cycles with dynamic profile assignment, and enforce lifecycle stage-gate readiness checks.
- **Risk Register, Incidents & Regulatory Crosswalks**: Track 5x5 risk postures against configurable risk appetite thresholds and map controls to **IMDA Model AI Governance Framework**, **ISO/IEC 42001**, **NIST AI RMF**, and **EU AI Act**.
- **Value, ROI & Board Reporting**: Separate Measured, Estimated, and Assumed benefits with SGD/USD currency conversion, Risk-Adjusted ROI, Value-at-Risk, CSV import/export, and one-click A4 PDF Board Pack generation.
- **Enterprise Readiness**: Role-based access control (6 governance roles), append-only hash-chained audit logging (`/audit`), OIDC/SSO readiness, an interactive User Manual (`/manual`), and an Online Training Portal (`/learn`).

---

## 1. Quick Start (Single Command with Docker Compose)

No local Node.js or PostgreSQL installation is required.

1. Copy the environment template and set strong secrets:
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and replace all `CHANGE_ME_*` placeholders:
   - `POSTGRES_PASSWORD`: strong database owner password (used only by `db` and the one-shot `migrate` service)
   - `APP_DB_PASSWORD`: distinct strong password for the least-privilege `aegisx_app` runtime role
   - `DATABASE_URL`: update the password portion to match `APP_DB_PASSWORD` (for non-Compose runs)
   - `SESSION_SECRET`: at least 32 random characters (for example `openssl rand -hex 32`)
   - `ENCRYPTION_KEY`: separate 32+ random character key for stored TOTP secrets, AI API keys, and alert webhooks
   - `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD`: initial administrator credentials
   - `SEED_DEMO_DATA`: defaults to `false` for a clean production start. Set to `true` to load the fictional demo dataset (12 AI assets across 3 business units and 2 countries, 20 risks, 10 incidents, 2 AAEF appraisal cycles, and SGD ROI data).

2. Start the application and PostgreSQL 16 database:
   ```bash
   docker compose up --build -d
   ```

3. Open `http://localhost:3000` and sign in with `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD`.

4. Health check endpoint:
   ```bash
   curl http://localhost:3000/api/health
   ```

---

## 2. Architecture and Packaging

- **Stack**: Next.js (App Router), TypeScript, Tailwind CSS, Recharts, and PostgreSQL 16 via Prisma ORM.
- **Services**:
  - `db`: `postgres:16-alpine` with `pg_isready` health check and named volume `postgres_data`. The PostgreSQL port is not published to the host by default.
  - `migrate`: one-shot service that waits for `db` health check, runs Prisma migrations (`prisma migrate deploy`), seeds reference configuration, and updates the `aegisx_app` role password before exiting.
  - `app`: Multi-stage Dockerfile running as non-root user `nextjs` (`UID 1001`), starting only after `migrate` completes successfully. It connects exclusively as `aegisx_app`, receives no owner or superuser credentials, and mounts named volume `evidence_uploads` at `/app/uploads`.
  - `adminer` (optional): database inspection UI enabled only when requested via `docker compose --profile tools up -d` on port `8080`.
- **Production Secret Guard**: In production mode (`NODE_ENV=production`), `docker-entrypoint.sh` refuses to start if `SESSION_SECRET` or `INITIAL_ADMIN_PASSWORD` are unset or still contain placeholder values.

### Development Mode (Hot Reload)
To run with source bind-mounts and hot reload:
```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

### Local Host Database Debugging
If you need direct host access to PostgreSQL on `127.0.0.1:5432`, copy the override example:
```bash
cp docker-compose.override.yml.example docker-compose.override.yml
docker compose up -d
```

---

## 3. Backup, Restore, and Machine Migration

### On-Demand Backup
Run the included backup script (uses `pg_dump -Fc` inside the `db` container):
```bash
./scripts/backup.sh
```
This writes a compressed custom-format dump to `./backups/aegisx_YYYYMMDD_HHMMSS.dump`.

### Restore from Backup
```bash
./scripts/restore.sh ./backups/aegisx_YYYYMMDD_HHMMSS.dump
```

### Scheduled Backups (Cron)
To run daily automated backups at 02:00 and retain 30 days of dumps, add a cron entry on the host:
```cron
0 2 * * * cd /path/to/aegisx && ./scripts/backup.sh && find ./backups -name "aegisx_*.dump" -mtime +30 -delete
```

### Moving Data to Another Machine
1. On the source machine, run `./scripts/backup.sh` and archive the uploaded evidence volume:
   ```bash
   ./scripts/backup.sh
   docker compose cp app:/app/uploads ./backups/uploads_backup
   ```
2. Copy the `.dump` file, `./backups/uploads_backup`, and `.env` to the target machine.
3. On the target machine, start the stack (`docker compose up -d`), restore the database, and copy the uploaded files:
   ```bash
   ./scripts/restore.sh ./backups/aegisx_YYYYMMDD_HHMMSS.dump
   docker compose cp ./backups/uploads_backup/. app:/app/uploads
   ```

---

## 4. Recommended Resource Limits

For production deployments, apply container resource limits in `docker-compose.override.yml` or your orchestrator:
- `app`: `1.0` CPU, `512M` to `1G` RAM.
- `db`: `1.0` to `2.0` CPU, `1G` to `2G` RAM, SSD-backed storage for `/var/lib/postgresql/data`.

### Reverse Proxy & Rate Limiting (`TRUST_PROXY`)

In production (`NODE_ENV=production`), AegisX refuses to start unless `TRUST_PROXY=true` is set, or `ALLOW_NO_TRUSTED_PROXY=true` is explicitly configured for local evaluation only.

When `TRUST_PROXY=true`, your reverse proxy **must** overwrite `X-Real-IP` with the true client socket address rather than forwarding a client-supplied header:

```nginx
# Nginx example
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

### Audit Log Tamper Protection & External Anchoring

Migrations run in the one-shot `migrate` service using the database owner (`MIGRATION_DATABASE_URL`), whilst the `app` runtime container connects exclusively as the non-owner, non-superuser `aegisx_app` role (`DATABASE_URL`) and receives no owner credentials. On `"AuditLogEntry"`, `aegisx_app` holds `SELECT` and `INSERT` privileges only—it cannot `UPDATE`, `DELETE`, `TRUNCATE`, `ALTER`, or disable `trg_audit_log_immutable`. At production start-up, AegisX verifies `current_user`, `rolsuper`, and `AuditLogEntry` ownership and refuses to start if connected as a superuser or table owner (unless `ALLOW_OWNER_DB_CONNECTION=true` is set for local evaluation).

The governance scheduler also anchors the latest audit entry ID and SHA-256 hash on start-up and periodically (`AUDIT_ANCHOR_INTERVAL_MINUTES`, default `15`) to `AUDIT_ANCHOR_FILE` and optionally `AUDIT_ANCHOR_URL`, skipping writes when the latest hash has not changed. The database records the anchor count and last anchored entry in `"AuditAnchorCheckpoint"` (insert-only for `aegisx_app`), and `verifyAuditLogChain` fails verification if the anchor file is missing, empty, truncated, or mismatched against stored hashes. If `AUDIT_ANCHOR_URL` is configured and supports `GET` read-back (returning `{ entryId, entryHash }`, an array, or `{ anchors: [...] }`), the verifier also compares against the remote collector; collectors that do not support `GET` read-back are still used as write-only sinks.

- **What this protects against:** Compromising the application runtime or its `aegisx_app` database role cannot alter historical audit rows, disable `trg_audit_log_immutable`, or silently delete/truncate the local anchor file without failing verification. When `AUDIT_ANCHOR_URL` ships anchors to a separate off-host collector, even full database compromise cannot rewrite already-anchored history undetected.
- **What this does not protect against:** Anyone holding database owner or superuser credentials (`POSTGRES_USER`), or root access on the host, can still alter database tables or local files. Without `AUDIT_ANCHOR_URL` pointing off-host, a host-level attacker can rewrite both the database and the local anchor file together; AegisX logs a start-up warning in production when `AUDIT_ANCHOR_URL` is unset.

### Upgrading from an Earlier Version

If you are upgrading an existing installation from commit `04789b8` or earlier:
1. Set `ENCRYPTION_KEY` in `.env` to a dedicated 32+ character random value (for example `openssl rand -hex 32`). Existing secrets encrypted under `SESSION_SECRET` continue to decrypt via the `SESSION_SECRET` fallback until re-encrypted with `prisma/reencrypt-secrets.cjs`.
2. Set `APP_DB_PASSWORD` in `.env` to a strong password distinct from `POSTGRES_PASSWORD` (the derived `${POSTGRES_PASSWORD}_app` fallback has been removed).
3. Run `docker compose up -d --build` so the `migrate` service updates `aegisx_app` and applies new migrations before `app` starts.

### Encryption Key Requirement & Upgrade Behaviour

In production (`NODE_ENV=production`), `ENCRYPTION_KEY` (at least 32 characters) is required for encrypting new secrets (`User.mfaSecret`, AI provider API keys, and alert webhooks). Existing installations upgrading from earlier versions where secrets were encrypted with `SESSION_SECRET` continue to decrypt cleanly via the `SESSION_SECRET` decryption-only fallback until re-encrypted.

To rotate `ENCRYPTION_KEY` (or migrate off `SESSION_SECRET`):
1. Set `ENCRYPTION_KEY` to the new 64-character hex key and set `ENCRYPTION_KEY_PREVIOUS` to the old `ENCRYPTION_KEY` value (if rotating from a prior `ENCRYPTION_KEY`; if migrating from `SESSION_SECRET`, leave `SESSION_SECRET` unchanged during this step).
2. Restart the container (`docker compose up -d`), then run the idempotent re-encryption command inside the container:
   ```bash
   docker compose exec app node ./prisma/reencrypt-secrets.cjs
   ```
3. Confirm `failureCount` is `0` in the JSON summary (the script never prints secret values and leaves any undecryptable record untouched).
4. Once `failureCount` is `0`, remove `ENCRYPTION_KEY_PREVIOUS` from `.env` (or rotate `SESSION_SECRET` if migrating off it) and restart the container.

---

## 5. Security Architecture & Hardening

AegisX is engineered with defence-in-depth controls for enterprise governance deployments:

- **Least-Privilege Database Isolation:** Migrations, seeding, and role setup run in a dedicated one-shot `migrate` service (`MIGRATION_DATABASE_URL`). The running `app` container receives no owner or superuser credentials and connects exclusively as `aegisx_app` with a distinct `APP_DB_PASSWORD`. At production start-up, `src/instrumentation.ts` verifies `current_user`, `rolsuper`, and `AuditLogEntry` ownership and refuses to start if connected as a superuser or table owner.
- **Tamper-Evident Audit Log & External Anchoring:** All state-changing actions append to a SHA-256 hash-chained `AuditLogEntry` table protected by a PostgreSQL immutability trigger (`trg_audit_log_immutable`) and `SELECT`/`INSERT`-only privileges for `aegisx_app`. The scheduler anchors the latest entry ID and hash at start-up and every `AUDIT_ANCHOR_INTERVAL_MINUTES` (default `15`) to `AUDIT_ANCHOR_FILE` and optionally an off-host `AUDIT_ANCHOR_URL` (with `AuditAnchorCheckpoint` count verification, delivery-failure alerting, and optional `GET` read-back).
- **Authentication, MFA & Brute-Force Protection:** Signed HTTP-only session cookies (`SESSION_SECRET` ≥ 32 characters), optional WebAuthn passkeys and TOTP MFA with step-replay protection, OIDC/SSO readiness, and `TRUST_PROXY` client IP validation. Sign-in rate limiting uses atomic reservation (`reserveRateLimit` / `releaseRateLimit`) so successful logins from shared NAT addresses are not penalised, whilst per-account brute-force attempts trigger progressive escalating cooldowns (`60s` → `180s` → `300s`), audit entries, and `LOGIN_LOCKOUT` alerts.
- **Secrets Encryption & Key Rotation:** Stored TOTP secrets, AI provider API keys, and alert webhooks are encrypted at rest with AES-256-GCM using `ENCRYPTION_KEY` (required and validated at start-up in production), with zero-downtime key rotation via `ENCRYPTION_KEY_PREVIOUS` and `prisma/reencrypt-secrets.cjs`.
- **Browser, CSRF & Upload Hardening:** Per-request cryptographic CSP nonces (`script-src 'self' 'nonce-...' 'strict-dynamic'`, `object-src 'none'`, `frame-ancestors 'none'`), `Origin` and `Sec-Fetch-Site` enforcement on state-changing `/api/*` routes, and a streamed 16 MB upload cap on `/api/evidence` returning `413`/`400` without buffering unbounded payloads.
- **SSRF & Outbound Fetch Protection:** Outbound webhook, AI provider, and anchor requests use `safePinnedFetch`, which pins DNS resolution to prevent DNS rebinding, disables redirects, caps response sizes (default 2 MB), and blocks cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`), private/loopback IPv4, reserved IPv6 (`::/128`, `100::/64`, `2001:db8::/32`), and embedded IPv4 in IPv6 forms (NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo `2001::/32`, ISATAP, and IPv4-mapped/compatible addresses).
- **RBAC, Asset Governance & CI Verification:** Six-role RBAC with owner/business-unit scoping, mandatory Accountable Owner on asset creation and editing, configured asset-type enforcement, separation of duties on stage-gate and AAEF sign-offs, and scoped Bearer telemetry keys. Continuous integration enforces ESLint, 76 Vitest unit and security tests against PostgreSQL 16, production dependency auditing (`npm audit`), `gitleaks` secret scanning, and executable file-mode checks.

---

## 6. Replacing Placeholder Framework Content

Where official wording from `github.com/ianloe/FRAME` and `github.com/ianloe/AAEF` was not supplied in the specification, configuration records are labelled `[PLACEHOLDER]`:
- `prisma/seed-data/frame-criteria.json`: 15 criteria and 0 to 4 maturity rubrics.
- `prisma/seed-data/aaef-profiles.json`: 4 AAEF performance profiles and rule thresholds.
- `src/lib/governance/roi-engine.ts`: extension stubs (`TODO`) for the **Agentic P&L Framework** and **Capability Capitalisation Model**.

All scoring rubrics, profile rules, risk appetite thresholds, and framework crosswalks are editable live in the **Admin Config** screen (`/admin`) without code changes.

---

## 7. Testing

Run the unit and security test suite (Vitest, 17 test files / 76 tests) covering FRAME scoring, AAEF trajectory and profile assignment, risk appetite evaluation, ROI/NPV/Value-at-Risk calculations, CSV round-tripping, A4 PDF Board Pack generation, database privilege guards, audit anchoring, rate limiting, upload limits, and SSRF protections:
```bash
npm test
```

---

## Attribution

**FRAME and AAEF by Ian Loe, Tactics Solutions, licensed CC BY-NC 4.0.**
