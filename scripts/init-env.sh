#!/bin/sh
# Creates .env with random local-only secrets, or adds any that a newer version needs. Never changes a value
# that is already there.
set -eu
cd "$(dirname "$0")/.."
rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
umask 077
touch .env
added=0
add() {
  if ! grep -q "^$1=" .env; then
    printf '%s=%s\n' "$1" "$2" >> .env
    added=$((added + 1))
  fi
}
add POSTGRES_PASSWORD "$(rand)"
add APP_DB_PASSWORD "$(rand)"
add SIGNING_SECRET "$(rand)$(rand)"
add KEYCLOAK_ADMIN_PASSWORD "$(rand)"
add CRM_DEMO_PASSWORD "demo-$(rand | cut -c1-12)"
# For `npm run dev` on this machine (Docker Compose sets its own values for the containers).
app_password=$(grep '^APP_DB_PASSWORD=' .env | cut -d= -f2-)
add DATABASE_URL "postgres://crm_app:${app_password}@127.0.0.1:55432/crm"
add OIDC_ISSUER "http://localhost:8080/realms/acme"
echo "Added $added value(s) to .env. Demo users sign in with the CRM_DEMO_PASSWORD in it." >&2
