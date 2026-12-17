#!/bin/sh
# Puts together the box's folder: infra/aws/box plus Morse's edge functions
# and migrations from supabase/. deploy.sh tars it for S3; a local test runs
# it with Docker as it is.
#
#   sh infra/aws/bundle.sh <empty folder>
set -eu
out=${1:?usage: bundle.sh <empty folder>}
root=$(cd "$(dirname "$0")/../.." && pwd)
[ ! -e "$out" ] || [ -z "$(ls -A "$out")" ] || { echo "$out isn't empty" >&2; exit 1; }
mkdir -p "$out/functions" "$out/migrations"
cp -R "$root/infra/aws/box/." "$out/"
for fn in _shared create-checkout billing-portal stripe-webhook; do
  cp -R "$root/supabase/functions/$fn" "$out/functions/$fn"
done
cp "$root/supabase/migrations/"*.sql "$out/migrations/"
chmod 0755 "$out/bootstrap.sh" "$out/migrate.sh" "$out/backup.sh"
echo "bundled into $out"
