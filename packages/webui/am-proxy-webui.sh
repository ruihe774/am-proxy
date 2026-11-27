#!/usr/bin/env bash
# Least-privilege launcher for the am-proxy webui (main.ts).
#
# Grants network access only to the listen address and read access only to
# the bundled UI assets:
#
#   ./am-proxy.sh | ./am-proxy-webui.sh [--host 127.0.0.1] [--port 8788]
#
# All arguments are passed through; main.ts validates them.

set -euo pipefail

die() {
  printf 'am-proxy-webui: %s\n' "$*" >&2
  exit 2
}

host=127.0.0.1
port=8788
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case ${args[i]} in
    --host=*) host=${args[i]#--host=} ;;
    --port=*) port=${args[i]#--port=} ;;
    --host) host=${args[i + 1]-} ;;
    --port) port=${args[i + 1]-} ;;
    --) break ;;
  esac
done

[[ $port =~ ^[0-9]+$ ]] || die "--port must be an integer between 0 and 65535 (got '$port')"
port=$((10#$port))

# Strip optional brackets; a bare IPv6 literal needs them in Deno's syntax.
host=${host#[}
host=${host%]}
[[ -n $host && $host != *[[:space:]/?#@\\,]* ]] ||
  die "--host must be a bare hostname or address (got '$host')"
if [[ $host == *:* ]]; then
  listen_net="[$host]:$port"
else
  listen_net="$host:$port"
fi

deno_bin=$(type -P deno) || die "deno was not found in PATH"

source_path=${BASH_SOURCE[0]}
if resolved=$(readlink -f -- "$source_path" 2>/dev/null); then
  source_path=$resolved
fi
case $source_path in
  */*) script_dir=${source_path%/*} ;;
  *) script_dir=. ;;
esac
script_dir=$(cd -- "$script_dir" && pwd -P) ||
  die "cannot resolve the directory containing this script"
main_path="$script_dir/main.ts"
[[ -f $main_path ]] || die "cannot find $main_path"

exec "$deno_bin" run \
  --no-prompt \
  --config "$script_dir/deno.json" \
  "--allow-net=$listen_net" \
  "--allow-read=$script_dir/static" \
  "$main_path" "$@"
