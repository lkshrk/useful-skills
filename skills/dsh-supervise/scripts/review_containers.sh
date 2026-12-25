#!/usr/bin/env bash
set -euo pipefail

LABEL="dsh-review.owner"

die() { echo "review_containers.sh: $*" >&2; exit 1; }

start_time() {
  local stat fields
  stat="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  read -ra fields <<<"${stat##*) }"
  [[ -n "${fields[19]:-}" ]] && echo "${fields[19]}"
}

# A PID means something only within one boot, PID namespace and user.
scope() { echo "$(cat /proc/sys/kernel/random/boot_id)/$(readlink /proc/self/ns/pid | tr -dc 0-9)/$(id -u)"; }

owner_ended() {
  local pid="$1" started="$2" now
  [[ -d "/proc/$pid" ]] || return 0
  now="$(start_time "$pid")" || return 1
  [[ "$now" != "$started" ]]
}

clean() {
  local kind="$1" list="$2" here id name owner pid started
  here="$(scope)"
  while read -r id name owner; do
    [[ -n "$id" ]] || continue
    IFS=/ read -r pid started <<<"${owner#"$here"/}"
    if [[ "$owner" != "$here"/* || ! "$pid" =~ ^[0-9]+$ || ! "$started" =~ ^[0-9]+$ ]]; then
      echo "left $kind $name: cannot tell whether its review still runs" >&2
    elif owner_ended "$pid" "$started"; then
      if docker "$kind" rm -f "$id" >/dev/null; then echo "removed $kind $name: its review (process $pid) has ended" >&2
      else echo "could not remove $kind $name" >&2; fi
    fi
  done <<<"$list"
}

[[ -r /proc/self/stat ]] || die "needs Linux /proc"
case "${1:-}" in
  label)
    [[ "${2:-}" =~ ^[0-9]+$ ]] || die "usage: review_containers.sh label PID"
    started="$(start_time "$2")" || die "no process $2"
    echo "$LABEL=$(scope)/$2/$started"
    ;;
  clean)
    containers="$(docker ps -a --filter "label=$LABEL" --format "{{.ID}} {{.Names}} {{.Label \"$LABEL\"}}")"
    networks="$(docker network ls --filter "label=$LABEL" --format "{{.ID}} {{.Name}} {{.Label \"$LABEL\"}}")"
    clean container "$containers"
    clean network "$networks"
    ;;
  *) die "usage: review_containers.sh label PID | clean" ;;
esac
