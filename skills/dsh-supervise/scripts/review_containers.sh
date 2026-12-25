#!/usr/bin/env bash
set -euo pipefail

KEY="dsh-review.owner"
WAIT="${REVIEW_DOCKER_TIMEOUT:-20}"

say() { echo "review_containers.sh: $*" >&2; }
die() { say "$*"; exit 1; }

docker_call() {
  local rc=0
  timeout -k 2 "$WAIT" docker "$@" || rc=$?
  if ((rc == 124 || rc == 137)); then
    say "Docker did not answer 'docker $1 $2' within $WAIT s"
    return 124
  fi
  return "$rc"
}

start_time() {
  local stat fields
  stat="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  read -ra fields <<<"${stat##*) }"
  [[ -n "${fields[19]:-}" ]] && echo "${fields[19]}"
}

namespace() { readlink "/proc/self/ns/$1" | tr -dc 0-9; }

# PID and start time mean something only within one boot, PID and time namespace, and user.
scope() {
  local boot pid_ns time_ns
  boot="$(cat /proc/sys/kernel/random/boot_id)" && pid_ns="$(namespace pid)" && time_ns="$(namespace time)" || return 1
  echo "$boot/$pid_ns/$time_ns/$(id -u)"
}

owner_ended() {
  local pid="$1" started="$2" now
  [[ -d "/proc/$pid" ]] || return 0
  now="$(start_time "$pid")" || return 1
  [[ "$now" != "$started" ]]
}

list() {
  if [[ "$1" == container ]]; then docker_call ps -a --no-trunc -q --filter "$2"
  else docker_call network ls --no-trunc -q --filter "$2"; fi
}

# Sets name, owner (as a JSON string, so on one line) and oom; fails when the object is gone.
inspect() {
  local kind="$1" id="$2" out left format
  format="{{.Name}} false {{json (index .Labels \"$KEY\")}}"
  [[ "$kind" == network ]] || format="{{.Name}} {{.State.OOMKilled}} {{json (index .Config.Labels \"$KEY\")}}"
  if ! out="$(docker_call "$kind" inspect --format "$format" "$id" 2>&1)"; then
    left="$(list "$kind" "id=$id")" || exit 1
    [[ -z "$left" ]] || die "cannot inspect $kind $id: $out"
    return 1
  fi
  read -r name oom owner <<<"$out"
  name="${name#/}"
}

remove() {
  local kind="$1" id="$2" out left rc=0 options=(-f)
  [[ "$kind" == network ]] || options=(-f -v)
  out="$(docker_call "$kind" rm "${options[@]}" "$id" 2>&1)" || rc=$?
  ((rc != 124)) || { echo "$out" >&2; exit 1; }
  ((rc != 0)) || return 0
  for _ in 1 2 3 4 5; do
    left="$(list "$kind" "id=$id")" || exit 1
    [[ -n "$left" ]] || return 0
    sleep 1
  done
  say "could not remove $kind $name: $out"
  return 1
}

clean() {
  local kind ids id name owner oom here pattern
  here="$(scope)" || die "cannot read /proc"
  pattern="^\"$here/([1-9][0-9]*)/([0-9]+)\"$"
  for kind in container network; do
    ids="$(list "$kind" "label=$KEY")" || exit 1
    for id in $ids; do
      inspect "$kind" "$id" || continue
      if [[ ! "$owner" =~ $pattern ]]; then
        say "left $kind $name: cannot tell whether its review still runs"
      elif owner_ended "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" && remove "$kind" "$id"; then
        say "removed $kind $name: its review has ended"
      fi
    done
  done
}

finish() {
  local kind ids id name owner oom label rc=0
  label="$(label "$1")" || exit 1
  for kind in container network; do
    ids="$(list "$kind" "label=$label")" || exit 1
    for id in $ids; do
      inspect "$kind" "$id" || continue
      [[ "$owner" == "\"${label#*=}\"" ]] || continue
      if [[ "$oom" == true ]]; then
        echo "REVIEW OUT OF MEMORY: $name hit its memory limit, so its test results are not valid" >&2
        rc=3
      fi
      remove "$kind" "$id" || true
    done
  done
  return "$rc"
}

label() {
  local here started
  here="$(scope)" || die "cannot read /proc"
  started="$(start_time "$1")" || die "no process $1"
  echo "$KEY=$here/$1/$started"
}

case "$*" in
  clean) clean ;;
  "label ${2:-}" | "finish ${2:-}")
    [[ "$2" =~ ^[1-9][0-9]*$ ]] || die "not a process id: $2"
    "$1" "$2"
    ;;
  *) die "usage: review_containers.sh label PID | finish PID | clean" ;;
esac
