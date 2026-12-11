#!/bin/sh
set -e

if [ "$1" = "migrate" ]; then
  if [ "$NODE_ENV" = "production" ]; then
    case "$INITIAL_ADMIN_PASSWORD" in
      ""|*CHANGE_ME*)
        echo "FATAL: INITIAL_ADMIN_PASSWORD is unset or still a placeholder value. Refusing to seed in production." >&2
        exit 1
        ;;
    esac
    case "$APP_DB_PASSWORD" in
      ""|*CHANGE_ME*)
        echo "FATAL: APP_DB_PASSWORD is unset or still a placeholder value. Refusing to configure runtime database role in production." >&2
        exit 1
        ;;
    esac
    if [ -n "$POSTGRES_PASSWORD" ] && [ "$APP_DB_PASSWORD" = "$POSTGRES_PASSWORD" ]; then
      echo "FATAL: APP_DB_PASSWORD must not equal POSTGRES_PASSWORD in production." >&2
      exit 1
    fi
  fi

  OWNER_DB_URL="${MIGRATION_DATABASE_URL:-$DATABASE_URL}"
  if [ -z "$OWNER_DB_URL" ]; then
    echo "FATAL: MIGRATION_DATABASE_URL (or DATABASE_URL) must be set for migrations." >&2
    exit 1
  fi

  echo "{\"level\":\"info\",\"msg\":\"Running Prisma migrations...\"}"
  DATABASE_URL="$OWNER_DB_URL" prisma migrate deploy

  echo "{\"level\":\"info\",\"msg\":\"Running idempotent seed...\"}"
  DATABASE_URL="$OWNER_DB_URL" node ./prisma/seed.cjs

  if [ -n "$APP_DB_USER" ] && [ -n "$APP_DB_PASSWORD" ]; then
    ESCAPED_PW=$(printf '%s' "$APP_DB_PASSWORD" | sed "s/'/''/g")
    printf "ALTER ROLE \"%s\" WITH LOGIN PASSWORD '%s';\n" "$APP_DB_USER" "$ESCAPED_PW" | prisma db execute --url "$OWNER_DB_URL" --stdin >/dev/null
  fi

  echo "{\"level\":\"info\",\"msg\":\"Database migration and role setup complete.\"}"
  exit 0
fi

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
  case "$ENCRYPTION_KEY" in
    ""|*CHANGE_ME*)
      echo "FATAL: ENCRYPTION_KEY is unset or still a placeholder value. Refusing to start in production." >&2
      exit 1
      ;;
  esac
  if [ "${#ENCRYPTION_KEY}" -lt 32 ]; then
    echo "FATAL: ENCRYPTION_KEY must be at least 32 characters in production." >&2
    exit 1
  fi
  case "$APP_DB_PASSWORD" in
    ""|*CHANGE_ME*)
      echo "FATAL: APP_DB_PASSWORD is unset or still a placeholder value. Refusing to start in production." >&2
      exit 1
      ;;
  esac
  if [ -n "$POSTGRES_PASSWORD" ] && [ "$APP_DB_PASSWORD" = "$POSTGRES_PASSWORD" ]; then
    echo "FATAL: APP_DB_PASSWORD must not equal POSTGRES_PASSWORD in production." >&2
    exit 1
  fi
  if [ "$TRUST_PROXY" != "true" ] && [ "$ALLOW_NO_TRUSTED_PROXY" != "true" ]; then
    echo "FATAL: TRUST_PROXY=true is required in production (or set ALLOW_NO_TRUSTED_PROXY=true for local evaluation)." >&2
    exit 1
  fi
fi

# Defence in depth: ensure no owner database credentials remain in the app process environment.
unset MIGRATION_DATABASE_URL OWNER_DB_URL POSTGRES_PASSWORD POSTGRES_USER

echo "{\"level\":\"info\",\"msg\":\"Starting AI Governance Command Centre...\"}"
exec node server.js
