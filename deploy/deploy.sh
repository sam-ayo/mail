#!/bin/sh
# The only command that the deploy key of GitHub Actions can run on the VM.
# The key has command="/opt/mail/deploy.sh",restrict in authorized_keys, so a
# push to main cannot get a shell on the VM. See "Connect GitHub Actions" in
# deploy/README.md.
#
# Usage: deploy.sh <commit SHA> <registry user>, with the registry token on
# standard input. With a restricted key, SSH puts the command that the client
# sent in SSH_ORIGINAL_COMMAND, so the script reads its arguments from there.
#
# The script logs in to GHCR, pulls the image of the commit, and replaces
# app-a, then app-b. It waits until each container is healthy, so the site
# does not stop. It does not change compose.yaml or the Caddyfile: a changed
# Compose file could mount the host into a container. Copy those files by hand.
set -eu
set -f

if [ -n "${SSH_ORIGINAL_COMMAND:-}" ]; then
  # shellcheck disable=SC2086 # Split the command into words. set -f stops glob expansion.
  set -- $SSH_ORIGINAL_COMMAND
  case "${1:-}" in
    deploy.sh | /opt/mail/deploy.sh) shift ;;
    *) echo "Only deploy.sh can run with this key." >&2; exit 1 ;;
  esac
fi

[ "$#" -eq 2 ] || { echo "Usage: deploy.sh <commit SHA> <registry user>" >&2; exit 1; }
tag=$1
user=$2
printf '%s' "$tag" | grep -Eq '^[0-9a-f]{40}$' || { echo "The commit SHA is not valid." >&2; exit 1; }
printf '%s' "$user" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,38}(\[bot\])?$' || { echo "The user is not valid." >&2; exit 1; }

cd /opt/mail
# The token is the job token of GitHub Actions. It ends with the job, and the
# trap removes the login also when the pull fails.
trap 'docker logout ghcr.io > /dev/null 2>&1 || true' EXIT
docker login ghcr.io -u "$user" --password-stdin > /dev/null
echo "IMAGE_TAG=$tag" > .env
docker compose pull --quiet app-a app-b
docker logout ghcr.io > /dev/null

for service in app-a app-b; do
  docker compose up -d --no-deps "$service"
  i=0
  while :; do
    i=$((i + 1))
    status=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q "$service")")
    [ "$status" = healthy ] && break
    if [ "$i" -ge 60 ]; then
      echo "$service is $status"
      docker compose logs --tail 50 "$service"
      exit 1
    fi
    sleep 2
  done
  echo "$service: healthy"
done

# Load a changed Caddyfile before Compose removes containers that Caddy can still use.
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
docker compose up -d --remove-orphans
docker image prune -f > /dev/null
