#!/usr/bin/env bash
# Tells Railway to build and deploy a commit. Railway is not connected to this repo through its
# GitHub app, so pushes do not deploy by themselves: the GitHub workflows call this instead.
# Usage: RAILWAY_TOKEN=<project token> scripts/railway-deploy.sh <commit-sha> map [routing]
set -euo pipefail

ENVIRONMENT_ID=79d87124-5be9-4512-afb2-3fe4e41fa74d   # production
declare -A SERVICES=(
  [map]=fffa601e-6b70-46a6-b774-33c177d38641
  [routing]=32430211-a54b-47ee-87aa-0998126c6dba
)

if [ -z "${RAILWAY_TOKEN:-}" ]; then
  echo "::warning::RAILWAY_TOKEN secret is not set - skipping the Railway deploy."
  exit 0
fi

SHA=$1
shift
for name in "$@"; do
  id=${SERVICES[$name]:?unknown service $name}
  body=$(printf '{"query":"mutation($s:String!,$e:String!,$c:String){ serviceInstanceDeployV2(serviceId:$s, environmentId:$e, commitSha:$c) }","variables":{"s":"%s","e":"%s","c":"%s"}}' "$id" "$ENVIRONMENT_ID" "$SHA")
  res=$(curl -sS --fail-with-body -m 60 https://backboard.railway.com/graphql/v2 \
    -H "Project-Access-Token: $RAILWAY_TOKEN" -H 'content-type: application/json' -d "$body")
  if echo "$res" | grep -q '"errors"'; then
    echo "::error::Railway deploy of $name failed: $res"
    exit 1
  fi
  echo "Railway deploy started for $name at $SHA"
done
