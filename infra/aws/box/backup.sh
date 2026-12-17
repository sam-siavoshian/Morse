#!/bin/bash
# Dumps Morse's database to s3://<bucket>/pg/ (the bucket keeps 30 days).
# Run nightly by morse-backup.timer; restore with pg_restore (infra/aws/README.md).
set -euo pipefail
: "${REGION:?set REGION}"
bucket=$(aws ssm get-parameter --region "$REGION" --name /morse/backend/config/bucket --query Parameter.Value --output text)
key="pg/morse-$(date -u +%Y%m%dT%H%M%SZ).dump"
cd /srv/morse
docker compose exec -T db pg_dump -U postgres -d postgres -Fc |
  aws s3 cp --region "$REGION" --only-show-errors - "s3://$bucket/$key"
# A dump that ran shows in CloudWatch; a missing point means it didn't.
aws cloudwatch put-metric-data --region "$REGION" --namespace Morse/Backend --metric-name BackupOk --value 1 --unit Count
echo "dumped to s3://$bucket/$key"
