#!/bin/bash
# Deploys Morse's backend to AWS, or updates it. Safe to run again.
#
#   bash infra/aws/deploy.sh backend    the accounts backend (bucket.yaml + backend.yaml)
#   bash infra/aws/deploy.sh cloud      Morse's model server (cloud/template.yaml),
#                                        pointed at the backend
#   bash infra/aws/deploy.sh mail       the support inbox (mail.yaml): support@<domain>,
#                                        forwarded to /morse/mail/forward-to
#   bash infra/aws/deploy.sh status     where things stand, and what's still to do
#
# Settings (environment): REGION (us-west-2), API_DOMAIN (api.trymorse.xyz),
# MAIL_FROM (no-reply@trymorse.xyz), SITE_URL (https://trymorse.xyz),
# GLOBAL_DAILY_USD (20), ALERT_EMAIL (none).
# Secrets are made here once and kept in Parameter Store; nothing secret is
# printed or written to disk. See infra/aws/README.md.
set -euo pipefail

REGION=${REGION:-us-west-2}
API_DOMAIN=${API_DOMAIN:-api.trymorse.xyz}
MAIL_FROM=${MAIL_FROM:-no-reply@trymorse.xyz}
SITE_URL=${SITE_URL:-https://trymorse.xyz}
GLOBAL_DAILY_USD=${GLOBAL_DAILY_USD:-20}
ALERT_EMAIL=${ALERT_EMAIL:-}
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
SECRET=/morse/backend/secret
SMTP_USER_NAME=morse-backend-ses-smtp

aws() { command aws --region "$REGION" "$@"; }
say() { printf '\n== %s\n' "$*"; }
has_param() { aws ssm get-parameter --name "$1" >/dev/null 2>&1; }
put_secret() { # name, value on stdin (never on the command line)
  local v; v=$(cat)
  aws ssm put-parameter --name "$1" --type SecureString --overwrite --cli-input-json \
    "$(jq -n --arg n "$1" --arg v "$v" '{Name: $n, Value: $v}')" >/dev/null
}
output() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
stack_exists() { aws cloudformation describe-stacks --stack-name "$1" >/dev/null 2>&1; }

need() { for c in "$@"; do command -v "$c" >/dev/null || { echo "needs $c" >&2; exit 1; }; done; }
need jq node tar

# ---------------------------------------------------------------- secrets
# All four together, once: a new JWT secret would sign everyone out and break
# the anon key already built into the app.
ensure_core_secrets() {
  local names=(postgres-password jwt-secret anon-key service-role-key) have=0
  for n in "${names[@]}"; do has_param "$SECRET/$n" && have=$((have + 1)); done
  if [ "$have" = 4 ]; then echo "secrets: already made"; return; fi
  [ "$have" = 0 ] || { echo "only $have of the 4 core secrets exist under $SECRET; fix that by hand, don't regenerate" >&2; exit 1; }
  local json; json=$(node "$HERE/keys.mjs" new)
  for n in "${names[@]}"; do jq -r --arg n "$n" '.[$n]' <<<"$json" | put_secret "$SECRET/$n"; done
  echo "secrets: made and stored"
}

# ---------------------------------------------------------------- email (SES)
ensure_email() {
  local domain=${MAIL_FROM#*@}
  if ! aws sesv2 get-email-identity --email-identity "$domain" >/dev/null 2>&1; then
    aws sesv2 create-email-identity --email-identity "$domain" >/dev/null
    echo "ses: started verifying $domain"
  fi
  if ! aws iam get-user --user-name "$SMTP_USER_NAME" >/dev/null 2>&1; then
    aws iam create-user --user-name "$SMTP_USER_NAME" --tags Key=purpose,Value=morse-backend-smtp >/dev/null
  fi
  # It may send only as the sign-in sender, nothing else.
  aws iam put-user-policy --user-name "$SMTP_USER_NAME" --policy-name send-sign-in-email --policy-document "$(jq -n \
    --arg arn "arn:aws:ses:$REGION:$(aws sts get-caller-identity --query Account --output text):identity/$domain" --arg from "$MAIL_FROM" \
    '{Version:"2012-10-17",Statement:[{Effect:"Allow",Action:"ses:SendRawEmail",Resource:$arn,Condition:{StringEquals:{"ses:FromAddress":$from}}}]}')"
  if ! has_param "$SECRET/smtp-pass"; then
    # A fresh key; any old one goes (the user only ever needs one).
    for k in $(aws iam list-access-keys --user-name "$SMTP_USER_NAME" --query 'AccessKeyMetadata[].AccessKeyId' --output text); do
      aws iam delete-access-key --user-name "$SMTP_USER_NAME" --access-key-id "$k"
    done
    local key; key=$(aws iam create-access-key --user-name "$SMTP_USER_NAME" --query AccessKey --output json)
    jq -r .AccessKeyId <<<"$key" | put_secret "$SECRET/smtp-user"
    jq -r .SecretAccessKey <<<"$key" | node "$HERE/keys.mjs" smtp "$REGION" | put_secret "$SECRET/smtp-pass"
    echo "ses: SMTP sign-in made and stored"
  fi
}

email_status() {
  local domain=${MAIL_FROM#*@} id
  id=$(aws sesv2 get-email-identity --email-identity "$domain" --output json 2>/dev/null) || { echo "ses: $domain not set up"; return; }
  if [ "$(jq -r .VerifiedForSendingStatus <<<"$id")" = true ]; then
    echo "ses: $domain verified"
  else
    echo "ses: $domain NOT verified yet. Add these CNAME records at its DNS host:"
    jq -r '.DkimAttributes.Tokens[]' <<<"$id" | while read -r t; do
      printf '   %s._domainkey.%s  CNAME  %s.dkim.amazonses.com\n' "$t" "$domain" "$t"
    done
  fi
  if [ "$(aws sesv2 get-account --query ProductionAccessEnabled --output text)" = True ]; then
    echo "ses: production access on (can email anyone)"
  else
    echo "ses: still in the sandbox: it can only email verified addresses. Ask AWS for production access (README)."
  fi
}

# ---------------------------------------------------------------- the box
upload_bundle() { # bucket -> prints the S3 version id
  local tmp; tmp=$(mktemp -d)
  sh "$HERE/bundle.sh" "$tmp/box" >/dev/null
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "$tmp/bundle.tgz" -C "$tmp/box" .
  aws s3api put-object --bucket "$1" --key box/bundle.tgz --body "$tmp/bundle.tgz" --query VersionId --output text
  rm -rf "$tmp"
}

run_on_box() { # instance id, bucket: fetch the bundle and run bootstrap.sh again
  local cmd
  cmd=$(aws ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript --timeout-seconds 1800 \
    --comment "morse backend update" --query Command.CommandId --output text --parameters "$(jq -n --arg b "$2" --arg r "$REGION" \
    '{commands: ["set -euo pipefail", "cd /srv/morse", "aws s3 cp --region \($r) s3://\($b)/box/bundle.tgz bundle.tgz", "tar -xzf bundle.tgz -C /srv/morse", "REGION=\($r) bash /srv/morse/bootstrap.sh"], executionTimeout: ["1800"]}')")
  echo "box: updating (command $cmd)"
  local status=Pending
  while [ "$status" = Pending ] || [ "$status" = InProgress ] || [ "$status" = Delayed ]; do
    sleep 10
    status=$(aws ssm get-command-invocation --command-id "$cmd" --instance-id "$1" --query Status --output text 2>/dev/null || echo Pending)
  done
  aws ssm get-command-invocation --command-id "$cmd" --instance-id "$1" --query StandardOutputContent --output text | tail -5
  [ "$status" = Success ] || { echo "box: update $status; the log is /var/log/morse-bootstrap.log on the box" >&2; exit 1; }
}

# CloudFront reads certificates only from us-east-1. Request it once; its DNS
# check record goes at API_DOMAIN's DNS host.
api_certificate() {
  [ -n "$API_DOMAIN" ] || return 0
  local arn
  arn=$(command aws acm list-certificates --region us-east-1 --certificate-statuses ISSUED \
    --query "CertificateSummaryList[?DomainName=='$API_DOMAIN'].CertificateArn | [0]" --output text)
  if [ "$arn" = None ] || [ -z "$arn" ]; then
    echo "no issued certificate for $API_DOMAIN in us-east-1: request it (README), add its DNS record, run this again" >&2
    exit 1
  fi
  echo "$arn"
}

wait_healthy() { # url
  for _ in $(seq 1 90); do
    if curl -fsS --max-time 10 "$1/health" >/dev/null 2>&1; then echo "backend: healthy at $1"; return; fi
    sleep 20
  done
  echo "backend: $1/health never answered; see the log group /morse/backend and /var/log/morse-bootstrap.log" >&2
  exit 1
}

deploy_backend() {
  say "bucket"
  aws cloudformation deploy --stack-name morse-backend-bucket --template-file "$HERE/bucket.yaml" --no-fail-on-empty-changeset >/dev/null
  local bucket; bucket=$(output morse-backend-bucket BucketName)
  echo "bucket: $bucket"

  say "secrets and email"
  ensure_core_secrets
  ensure_email

  say "box files"
  echo "bundle: version $(upload_bundle "$bucket")"

  say "stack (a first run takes ~15 minutes: CloudFront)"
  local existed=0; stack_exists morse-backend && existed=1
  # The box keeps the image it runs. Left to the latest Amazon Linux image,
  # a new release makes CloudFormation replace the box, and the new one can't
  # take the database's disk while the old one holds it: the update fails and
  # rolls back. So the image is pinned in /morse/backend/config/ami: the
  # running box's own on an update, the latest only for a first install.
  # (Security fixes reach the box through dnf; a new image is a planned move.)
  local ami ami_param=/morse/backend/config/ami
  if [ "$existed" = 1 ]; then
    ami=$(aws ec2 describe-instances --instance-ids "$(output morse-backend InstanceId)" --query 'Reservations[0].Instances[0].ImageId' --output text)
  else
    ami=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text)
  fi
  case "$ami" in ami-*) ;; *) echo "couldn't tell which image the box runs (got: $ami)" >&2; exit 1;; esac
  aws ssm put-parameter --name "$ami_param" --type String --data-type aws:ec2:image --overwrite --value "$ami" >/dev/null
  echo "image: $ami (pinned)"
  local cert; cert=$(api_certificate)
  local pl; pl=$(aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
    --query 'PrefixLists[0].PrefixListId' --output text)
  aws cloudformation deploy --stack-name morse-backend --template-file "$HERE/backend.yaml" --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset --parameter-overrides BucketName="$bucket" CloudFrontPrefixList="$pl" SiteUrl="$SITE_URL" MailFrom="$MAIL_FROM" \
    ApiDomain="$API_DOMAIN" CertificateArn="$cert" AmiId="$ami_param"
  local url box cdn; url=$(output morse-backend PublicUrl); box=$(output morse-backend InstanceId); cdn=$(output morse-backend CloudFrontDomain)
  [ "$existed" = 1 ] && run_on_box "$box" "$bucket"
  # Straight to CloudFront, so a DNS record still on its way doesn't fail this.
  wait_healthy "https://$cdn"
  if [ -n "$API_DOMAIN" ] && [ "$(dig +short CNAME "$API_DOMAIN" | sed 's/\.$//')" != "$cdn" ]; then
    echo "dns: point $API_DOMAIN at $cdn (CNAME)"
  fi

  say "done"
  echo "MORSE_SUPABASE_URL      $url"
  echo "MORSE_SUPABASE_ANON_KEY in Parameter Store: $SECRET/anon-key (public by design; goes into the app)"
  email_status
}

deploy_cloud() {
  stack_exists morse-backend || { echo "deploy the backend first" >&2; exit 1; }
  local url bucket; url=$(output morse-backend PublicUrl); bucket=$(output morse-backend-bucket BucketName)
  say "cloud secrets"
  # The server's own copies, where cloud/template.yaml reads them (/morse/).
  aws ssm get-parameter --name "$SECRET/service-role-key" --with-decryption --query Parameter.Value --output text | put_secret /morse/supabase-service-key
  aws ssm get-parameter --name "$SECRET/jwt-secret" --with-decryption --query Parameter.Value --output text | put_secret /morse/supabase-jwt-secret
  has_param /morse/openai-api-key || { echo "put Morse's OpenAI key in /morse/openai-api-key first (README)" >&2; exit 1; }
  echo "cloud: secrets in place"

  say "cloud stack"
  (cd "$ROOT/cloud" && node scripts/build.js >/dev/null)
  local packaged; packaged=$(mktemp)
  aws cloudformation package --template-file "$ROOT/cloud/template.yaml" --s3-bucket "$bucket" --s3-prefix cloud --output-template-file "$packaged" >/dev/null
  aws cloudformation deploy --stack-name morse-cloud --template-file "$packaged" --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND \
    --no-fail-on-empty-changeset --parameter-overrides SupabaseUrl="$url" JwtMode=secret GlobalDailyUsd="$GLOBAL_DAILY_USD" AlertEmail="$ALERT_EMAIL"
  rm -f "$packaged"
  local cloud; cloud=$(output morse-cloud MorseCloudUrl); cloud=${cloud%/}
  curl -fsS --max-time 20 "$cloud/v1/health" >/dev/null && echo "cloud: healthy" || { echo "cloud: $cloud/v1/health didn't answer" >&2; exit 1; }
  echo "MORSE_CLOUD_URL         $cloud"
}

deploy_mail() {
  stack_exists morse-backend-bucket || { echo "deploy the backend first (its bucket holds the function's code)" >&2; exit 1; }
  local domain=${MAIL_FROM#*@} bucket forward
  bucket=$(output morse-backend-bucket BucketName)
  # The owner's own inbox: kept in Parameter Store, never in the repo.
  forward=$(aws ssm get-parameter --name /morse/mail/forward-to --query Parameter.Value --output text 2>/dev/null) || {
    echo "put the address to forward to in /morse/mail/forward-to first (README)" >&2; exit 1; }
  say "mail stack"
  local packaged; packaged=$(mktemp)
  aws cloudformation package --template-file "$HERE/mail.yaml" --s3-bucket "$bucket" --s3-prefix mail --output-template-file "$packaged" >/dev/null
  aws cloudformation deploy --stack-name morse-mail --template-file "$packaged" --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset --parameter-overrides Domain="$domain" ForwardTo="$forward"
  rm -f "$packaged"
  # One rule set is active per region; make Morse's the one.
  aws ses set-active-receipt-rule-set --rule-set-name morse-mail
  local mx; mx=$(output morse-mail MxRecord)
  echo "mail: $(output morse-mail Address) is forwarded"
  if ! dig +short MX "$domain" | grep -q "$mx"; then echo "dns: add an MX record for $domain: 10 $mx"; fi
}

status() {
  stack_exists morse-backend && echo "backend: $(output morse-backend PublicUrl)" || echo "backend: not deployed"
  stack_exists morse-cloud && echo "cloud:   $(output morse-cloud MorseCloudUrl)" || echo "cloud:   not deployed"
  email_status
}

case "${1:-}" in
  backend) deploy_backend ;;
  cloud) deploy_cloud ;;
  mail) deploy_mail ;;
  status) status ;;
  *) echo "usage: deploy.sh backend | cloud | mail | status" >&2; exit 2 ;;
esac
