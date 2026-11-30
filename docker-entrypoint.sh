#!/bin/sh
set -e

if [ "$NODE_ENV" = "production" ]; then
  case "$SESSION_SECRET" in
    ""|*CHANGE_ME*)
      echo "FATAL: SESSION_SECRET is unset or still a placeholder value. Refusing to start in production." >&2
      exit 1
      ;;
  esac
  if [ "${#SESSION_SECRET}" -lt 32 ]; then
    echo "FATAL: SESSION_SECRET must be at least 32 characters in production." >&2
    exit 1
  fi
  case "$INITIAL_ADMIN_PASSWORD" in
    ""|*CHANGE_ME*)
      echo "FATAL: INITIAL_ADMIN_PASSWORD is unset or still a placeholder value. Refusing to start in production." >&2
      exit 1
      ;;
  esac
  if [ "$TRUST_PROXY" != "true" ] && [ "$ALLOW_NO_TRUSTED_PROXY" != "true" ]; then
    echo "FATAL: TRUST_PROXY=true is required in production (or set ALLOW_NO_TRUSTED_PROXY=true for local evaluation)." >&2
    exit 1
  fi
fi

# Run migrations and idempotent seed using the owner connection string when provided.
OWNER_DB_URL="${MIGRATION_DATABASE_URL:-$DATABASE_URL}"

echo "{\"level\":\"info\",\"msg\":\"Running Prisma migrations...\"}"
DATABASE_URL="$OWNER_DB_URL" prisma migrate deploy

echo "{\"level\":\"info\",\"msg\":\"Running idempotent seed...\"}"
DATABASE_URL="$OWNER_DB_URL" node ./prisma/seed.cjs

if [ -n "$APP_DB_USER" ] && [ -n "$APP_DB_PASSWORD" ] && [ -n "$MIGRATION_DATABASE_URL" ]; then
  ESCAPED_PW=$(printf '%s' "$APP_DB_PASSWORD" | sed "s/'/''/g")
  printf "ALTER ROLE \"%s\" WITH LOGIN PASSWORD '%s';\n" "$APP_DB_USER" "$ESCAPED_PW" | DATABASE_URL="$OWNER_DB_URL" prisma db execute --stdin >/dev/null
fi

echo "{\"level\":\"info\",\"msg\":\"Starting AI Governance Command Centre...\"}"
exec node server.js
