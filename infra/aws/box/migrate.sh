#!/bin/bash
# Applies supabase/migrations (copied into ./migrations) that the database
# hasn't had yet, each with its record in one transaction, in name order. The
# record table is the Supabase CLI's own, so `supabase migration list` agrees.
set -euo pipefail
cd "$(dirname "$0")"
psql() { docker compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q "$@"; }

psql <<'SQL'
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (
  version text primary key,
  statements text[],
  name text
);
SQL

applied=$(psql -At -c "select version from supabase_migrations.schema_migrations")
for file in $(ls migrations/*.sql | sort); do
  base=$(basename "$file" .sql)
  version=${base%%_*}
  name=${base#*_}
  case "$version" in *[!0-9]*|'') echo "skipping $file: no version"; continue;; esac
  if grep -qx "$version" <<<"$applied"; then continue; fi
  echo "applying $base"
  { cat "$file"; printf "\ninsert into supabase_migrations.schema_migrations (version, name) values ('%s', '%s');\n" "$version" "$name"; } |
    psql --single-transaction
done
echo "migrations up to date"
