#!/usr/bin/env bash
set -euo pipefail

worker_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
env_file="$worker_dir/.env.demo"
container=labpool-demo-agent
image=labpool-demo-worker
workspace=/tmp/labpool-worker-workspaces

if [[ $# == 1 && $1 == --start ]]; then
  enroll=false
elif [[ $# == 2 && $1 =~ ^https?://[^[:space:]]+$ && -n $2 ]]; then
  enroll=true
  api=${1%/}
  hostname=$2
else
  printf 'Usage: bash worker/setup.sh API_URL HOSTNAME\n       bash worker/setup.sh --start\n' >&2
  exit 2
fi

docker_command=(docker)
if ! docker info >/dev/null 2>&1; then
  docker_command=(sudo docker)
  "${docker_command[@]}" info >/dev/null
fi

if [[ $enroll == true ]]; then
  command -v curl >/dev/null
  command -v jq >/dev/null
  "${docker_command[@]}" build -t "$image" "$worker_dir"

  umask 077
  staged=$(mktemp "$worker_dir/.env.demo.XXXXXX")
  trap 'rm -f -- "$staged"' EXIT
  read -rsp 'Enrollment code: ' code
  printf '\n'
  printf '%s' "$code" |
    jq -Rs --arg hostname "$hostname" --argjson cpu "$(nproc)" \
      --argjson memory "$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)" \
      '{enrollment_code: ., hostname: $hostname, cpu_total: $cpu, mem_total: $memory}' |
    curl -fsS --max-time 60 -H 'Content-Type: application/json' --data-binary @- "$api/workers/enroll" |
    jq -er --arg api "$api" '
      select((.worker_id | type) == "string" and (.worker_token | type) == "string")
      | "API_URL=\($api)\nWORKER_ID=\(.worker_id)\nWORKER_TOKEN=\(.worker_token)"
    ' > "$staged"
  mv -- "$staged" "$env_file"
  printf 'Credentials saved. If Docker startup fails, rerun bash worker/setup.sh --start.\n'
fi

if [[ ! -r $env_file ]]; then
  printf 'Worker credentials are missing. Authorize a worker in the dashboard first.\n' >&2
  exit 1
fi

if [[ $enroll == false ]] &&
   [[ $("${docker_command[@]}" container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container" 2>/dev/null | awk '/^WORKER_ID=/{print}' || true) == "$(awk '/^WORKER_ID=/{print}' "$env_file")" ]]; then
  "${docker_command[@]}" start "$container"
else
  if "${docker_command[@]}" container inspect "$container" >/dev/null 2>&1; then
    "${docker_command[@]}" stop -t 60 "$container"
    "${docker_command[@]}" rename "$container" "$container-old-$(date +%s)"
  fi
  "${docker_command[@]}" run -d --name "$container" \
    --env-file "$env_file" \
    -e WORKER_WORKSPACE_DIR="$workspace" \
    -v "$workspace:$workspace" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    "$image"
fi
"${docker_command[@]}" logs --since 30s "$container"
