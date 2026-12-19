# Morse's backend on AWS

Sign-in, the credit ledger and the Stripe functions, on Morse's own AWS
account instead of a hosted Supabase project. It runs the open-source parts of
Supabase that Morse uses, so the app, `supabase/migrations` and
`supabase/functions` work unchanged:

| Piece | Runs as | Morse uses it for |
|---|---|---|
| Postgres 17 | `supabase/postgres` | accounts, the credit ledger, plans |
| GoTrue | `supabase/gotrue` | the 6-digit email code, sessions (`/auth/v1`) |
| PostgREST | `postgrest/postgrest` | `account_summary` and the ledger reads (`/rest/v1`) |
| edge-runtime | `supabase/edge-runtime` | `create-checkout`, `billing-portal`, `stripe-webhook` (`/functions/v1`) |
| Caddy | `caddy` | sends each path to its service; nothing else is reachable |

Versions are pinned in `box/compose.yml`, from Supabase's own self-hosting
setup.

## How it fits together

```
app / cloud server ──https──▶ CloudFront ──AWS network (VPC origin)──▶ box :80 (Caddy)
                                                                         ├─ /auth/v1      → GoTrue
                                                                         ├─ /rest/v1      → PostgREST ─▶ Postgres (/data, its own disk)
                                                                         └─ /functions/v1 → edge-runtime ─▶ Stripe
box ──NAT gateway──▶ the internet (images, npm, Stripe, SES SMTP)
```

- **The box has no public address.** It sits in a private subnet; CloudFront
  reaches it over AWS's network, and its security group lets in only
  CloudFront, on port 80. No SSH: use Session Manager.
- **TLS ends at CloudFront**, at `https://api.trymorse.xyz`.
- **Per-IP limits use the address CloudFront saw.** A CloudFront function
  sets `X-Morse-Client-IP` and replaces anything the client sent; GoTrue's
  limits key on it.
- **The database has its own encrypted disk** (`DataVolume`). Replacing or
  rebuilding the box keeps it; deleting the stack snapshots it first.
- **Backups:** AWS Backup snapshots that disk daily (kept 14 days), and
  `morse-backup.timer` dumps the database to the bucket's `pg/` nightly (kept
  30 days, metric `Morse/Backend BackupOk`).
- **A failed host:** EC2 moves the box to a healthy one (`RecoverAlarm`);
  Docker restarts any service that dies.
- **Logs:** every service logs to the CloudWatch group `/morse/backend`
  (30 days); the box's setup log is `/var/log/morse-bootstrap.log`.

Cost, roughly, a month: the box (t4g.medium) $25, NAT gateway $33, disks and
snapshots $5, CloudFront and the rest a few dollars.

## Deploy

Needs the AWS CLI signed in to Morse's account, `jq` and Node.

```sh
bash infra/aws/deploy.sh backend   # bucket, secrets, email, box, CloudFront (~15 min the first time)
bash infra/aws/deploy.sh cloud     # Morse's model server, pointed at the backend
bash infra/aws/deploy.sh status    # addresses, and whether email can go out yet
```

Run them again after any change to `infra/aws/box`, `supabase/functions` or
`supabase/migrations`: the box fetches its files again and runs
`bootstrap.sh`, which applies new migrations (each once, in one transaction)
and restarts only what changed.

The box keeps the image it runs (`/morse/backend/config/ami`, set by
`deploy.sh` from the running box). A newer Amazon Linux image would make
CloudFormation replace the box, and the new box can't take the database's
disk while the old one holds it: the update fails and rolls back. Security
fixes reach the box through `dnf`; moving to a new image is a planned box
replacement, not part of a deploy.

`deploy.sh` makes the secrets once and keeps them in Parameter Store under
`/morse/backend/secret/` (SecureString): the database password, the JWT
secret, the anon and service keys, and the SES SMTP sign-in. It never prints
them. The anon key is public by design (it goes into the app; row-level
security decides what it can read). **Never delete or regenerate the JWT
secret**: every session ends and every installed app's anon key stops
working.

### The backend's address

The app is built with `https://api.trymorse.xyz`, never CloudFront's own
address, so the backend can move without a new app. Once, before the first
deploy:

```sh
aws acm request-certificate --region us-east-1 --domain-name api.trymorse.xyz --validation-method DNS
aws acm describe-certificate --region us-east-1 --certificate-arn <arn> \
  --query Certificate.DomainValidationOptions[0].ResourceRecord   # add this CNAME at the DNS host
```

After the deploy, point `api.trymorse.xyz` at the stack's `CloudFrontDomain`
output (CNAME); `deploy.sh` says so if it isn't yet.

### Before people can sign in

1. **Verify the sending domain.** `deploy.sh status` prints three CNAME
   records; add them at `trymorse.xyz`'s DNS host (Vercel DNS). SES checks on
   its own.
2. **Leave the SES sandbox.** New accounts can only email verified addresses.
   SES console → Account dashboard → Request production access: transactional
   email, sign-in codes for Morse's app, one email per sign-in, at most 60 an
   hour. AWS usually answers within a day.

### Google and GitHub sign-in

Off until their keys are in Parameter Store (`/morse/backend/secret/`,
SecureString). The app shows "Continue with Google" or "Continue with GitHub"
only once the server says that one is on (`/auth/v1/settings`), so nothing
changes for people until then. Run `deploy.sh backend` after setting them.

1. **Google.** console.cloud.google.com → a project for Morse → Google Auth
   Platform. Branding: app name Morse, `trymorse.xyz` as the authorized
   domain. Audience: External, then Publish (email and profile need no Google
   review). Clients → Create client → Web application, with the redirect URI
   `<PublicUrl>/auth/v1/callback` (`https://api.trymorse.xyz/auth/v1/callback`).
2. **GitHub.** github.com/settings/developers → New OAuth App: homepage
   `https://trymorse.xyz`, callback `<PublicUrl>/auth/v1/callback`.

| Parameter | Value |
|---|---|
| `google-client-id`, `google-client-secret` | the Google client's id and secret |
| `github-client-id`, `github-client-secret` | the GitHub OAuth App's client id and a client secret |

Each is on only when both its id and secret are set. The app sends the browser
back to a one-time page on `127.0.0.1` (RFC 8252, with PKCE), which Auth
accepts on any port, so there's no allow list to keep.

### Stripe

The functions read these from Parameter Store (`/morse/backend/secret/`,
SecureString); run `deploy.sh backend` after setting them. Until they're set,
buying credits answers with an error and nothing else is affected.

| Parameter | Value |
|---|---|
| `stripe-secret-key` | the live secret key (`sk_live_...`) |
| `stripe-webhook-secret` | the signing secret of a webhook to `<PublicUrl>/functions/v1/stripe-webhook` |
| `stripe-price-starter`, `stripe-price-pro`, `stripe-price-pack-1000`, `stripe-price-pack-2600` | the live Price ids (`supabase/README.md`) |

```sh
read -rs v && aws ssm put-parameter --region us-west-2 --type SecureString \
  --name /morse/backend/secret/stripe-secret-key --value "$v" --overwrite
```

Never set test-mode keys here: a test card would buy real credits.

## The support inbox

`support@trymorse.xyz` is the address in the terms, the privacy policy and the
site's footer. SES receives its mail, keeps each message in a private bucket
for 90 days, and a small function (`infra/aws/mail/`) sends it on to the
owner's own inbox. From shows "<sender> via Morse", and Reply-To is the
sender, so a reply goes straight back to them. Spam, viruses and mail its own
domain says to reject are dropped.

Once, the inbox to forward to (kept out of the repo):

```sh
aws ssm put-parameter --region us-west-2 --type String --name /morse/mail/forward-to --value you@example.com
```

Then `bash infra/aws/deploy.sh mail`, and the MX record it prints at the DNS
host: `trymorse.xyz  MX  10 inbound-smtp.us-west-2.amazonaws.com`. Failed
forwards raise the `ForwarderErrors` alarm; the function logs to
`/morse/mail-forwarder`, and the raw mail is still in the bucket.

Answer from your own inbox as `support@trymorse.xyz` by adding it as a "send
mail as" address there, with SES SMTP (Parameter Store `smtp-user` and
`smtp-pass`, `email-smtp.us-west-2.amazonaws.com:587`).

## Run things on the box

```sh
aws ssm start-session --region us-west-2 --target <InstanceId>
sudo -i; cd /srv/morse
docker compose ps
docker compose logs --tail 100 auth
docker compose exec db psql -U postgres
```

## Restore

From a nightly dump, onto the running box:

```sh
aws s3 cp s3://<bucket>/pg/morse-<time>.dump /tmp/morse.dump
docker compose exec -T db pg_restore -U postgres -d postgres --clean --if-exists < /tmp/morse.dump
```

From a disk snapshot (the whole database as it was): AWS Backup → the
`morse-backend` vault → restore the volume, stop the box, swap the volumes,
start it.

## Test it on your own computer

```sh
sh infra/aws/bundle.sh /tmp/morse-box
```

gives the box's folder. Add a `.env` (the keys `bootstrap.sh` writes) and a
`compose.override.yml` that swaps the `awslogs` logging for `json-file` and
`/data/postgres` for a local folder, then `docker compose up -d --wait` and
`bash migrate.sh`.
