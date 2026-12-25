import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "../skills/dsh-supervise/scripts/review_containers.sh");

// Stands in for Docker: one directory per object, looked up by full id, then name, then id prefix.
const FAKE_DOCKER = `#!/usr/bin/env bash
root="$(dirname "$0")"
echo "$*" >> "$root/calls"
[[ ! -e "$root/hang" ]] || exec sleep 30
kind="$1"; command="$2"; target="\${!#}"
[[ "$1 $2" != "ps -a" ]] || { kind=container; command=ls; }
cd "$root/$kind"
find_id() {
  [[ -d "$1" ]] && { echo "$1"; return; }
  for d in *; do [[ -d "$d" && "$(cat "$d/name")" == "$1" ]] && { echo "$d"; return; }; done
  for d in *; do [[ "$d" == "$1"* ]] && { echo "$d"; return; }; done
  return 1
}
case "$command" in
  ls)
    [[ "$*" =~ --filter\\ (label|id)=([^ ]+) ]]; field="\${BASH_REMATCH[1]}"; value="\${BASH_REMATCH[2]}"
    for d in *; do
      [[ -d "$d" ]] || continue
      if [[ "$field" == id ]]; then [[ "$d" == "$value"* ]] || continue
      else
        [[ -e "$d/label" ]] || continue
        [[ "$value" != *=* || "$(cat "$d/label")" == "\${value#*=}" ]] || continue
      fi
      id="$d"; [[ "$*" == *--no-trunc* ]] || id="\${d:0:12}"
      if [[ "$*" == *--format* ]]; then echo "$id $(cat "$d/name") $(cat "$d/label")"; else echo "$id"; fi
    done ;;
  inspect)
    id="$(find_id "$target")" || { echo "No such object" >&2; exit 1; }
    oom=false; [[ ! -e "$id/oom" ]] || oom=true
    label="$(cat "$id/label")"; [[ "$*" != *json* ]] || label="\\"\${label//$'\\n'/\\\\n}\\""
    echo "$(cat "$id/name") $oom $label" ;;
  rm)
    id="$(find_id "$target")" || { echo "No such object" >&2; exit 1; }
    [[ ! -e "$id/raced" ]] || { rm -r "$id"; echo "removal is already in progress" >&2; exit 1; }
    [[ ! -e "$id/stuck" ]] || { echo "permission denied" >&2; exit 1; }
    rm -r "$id" ;;
  *) exit 9 ;;
esac
`;

const id = (n: number) => n.toString(16).repeat(64).slice(0, 64);

describe.if(process.platform === "linux")("review_containers.sh", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "review-containers-"));
    for (const kind of ["container", "network"]) mkdirSync(path.join(dir, kind));
    writeFileSync(path.join(dir, "docker"), FAKE_DOCKER);
    chmodSync(path.join(dir, "docker"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  type Kind = "container" | "network";
  const add = (kind: Kind, n: number, name: string, label?: string, flag?: string) => {
    const target = path.join(dir, kind, id(n));
    mkdirSync(target);
    writeFileSync(path.join(target, "name"), name);
    if (label !== undefined) writeFileSync(path.join(target, "label"), label);
    if (flag) writeFileSync(path.join(target, flag), "");
  };
  const left = (kind: Kind) => readdirSync(path.join(dir, kind)).map((d) => readFileSync(path.join(dir, kind, d, "name"), "utf8")).sort();
  const run = (...args: string[]) =>
    spawnSync("bash", [SCRIPT, ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, REVIEW_DOCKER_TIMEOUT: "1" },
    });
  const ownerOf = (pid: number) => run("label", String(pid)).stdout.trim().replace(/^dsh-review\.owner=/, "");

  async function endedOwner(): Promise<string> {
    const child = spawn("sleep", ["60"]);
    const owner = ownerOf(child.pid!);
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.kill("SIGKILL");
    await closed;
    return owner;
  }

  test("clean removes what a killed run left and keeps what a running one uses", async () => {
    const ended = await endedOwner();
    const running = ownerOf(process.pid);
    for (const kind of ["container", "network"] as const) {
      add(kind, 1, "dead", ended);
      add(kind, 2, "alive", running);
      add(kind, 3, "unlabelled");
    }
    const result = run("clean");
    expect(result.status).toBe(0);
    expect(left("container")).toEqual(["alive", "unlabelled"]);
    expect(left("network")).toEqual(["alive", "unlabelled"]);
    expect(readFileSync(path.join(dir, "calls"), "utf8")).toContain(`container rm -f -v ${id(1)}`);
  });

  test("an object named like the short id of a leftover is not hit", async () => {
    const ended = await endedOwner();
    for (const kind of ["container", "network"] as const) {
      add(kind, 1, "dead", ended);
      add(kind, 2, id(1).slice(0, 12));
    }
    run("clean");
    expect(left("container")).toEqual([id(1).slice(0, 12)]);
    expect(left("network")).toEqual([id(1).slice(0, 12)]);
  });

  test("a line break in a foreign label cannot name another container", async () => {
    const ended = await endedOwner();
    add("container", 1, "victim");
    add("container", 2, "foreign", `x\n${id(1)} victim ${ended}`);
    add("container", 3, "appended", `${ended}\nx`);
    const result = run("clean");
    expect(left("container")).toEqual(["appended", "foreign", "victim"]);
    expect(result.stderr.match(/cannot tell whether its review still runs/g)).toHaveLength(2);
  });

  test("the label names the process with everything its id depends on", () => {
    const namespace = (kind: string) => readlinkSync(`/proc/self/ns/${kind}`).replace(/\D/g, "");
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const scope = [boot, namespace("pid"), namespace("time"), process.getuid!(), process.pid].join("/");
    expect(ownerOf(process.pid)).toMatch(new RegExp(`^${scope}/[1-9]\\d*$`));
  });

  test("a reused process id does not keep a leftover", () => {
    add("container", 1, "reused", ownerOf(process.pid).replace(/\d+$/, "1"));
    run("clean");
    expect(left("container")).toEqual([]);
  });

  test("clean leaves another boot, PID namespace, time namespace or user, and broken labels", async () => {
    const parts = (await endedOwner()).split("/");
    const owners = [0, 1, 2, 3].map((i) => parts.with(i, "7").join("/"));
    owners.push(parts.with(4, "").join("/"), parts.with(4, "0").join("/"), parts.slice(0, 5).join("/"), "garbage", "");
    owners.forEach((owner, i) => add("container", i + 1, `c${i}`, owner));
    const result = run("clean");
    expect(left("container")).toHaveLength(9);
    expect(result.stderr.match(/cannot tell whether its review still runs/g)).toHaveLength(9);
    expect(result.status).toBe(0);
  });

  test("a failed removal is reported unless another cleanup was faster", async () => {
    const ended = await endedOwner();
    add("container", 1, "stuck", ended, "stuck");
    add("container", 2, "raced", ended, "raced");
    add("container", 3, "dead", ended);
    const result = run("clean");
    expect(left("container")).toEqual(["stuck"]);
    expect(result.stderr).toContain("could not remove container stuck: permission denied");
    expect(result.stderr).not.toContain("could not remove container raced");
  }, 15000);

  test("a Docker that hangs ends the cleanup with a clear message", () => {
    writeFileSync(path.join(dir, "hang"), "");
    const result = run("clean");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Docker did not answer 'docker ps -a' within 1 s");
  }, 15000);

  test("finish names a container that ran out of memory and removes only this run's objects", async () => {
    const mine = ownerOf(process.pid);
    add("container", 1, "review-1-suite", mine);
    add("container", 2, "review-1-postgres", mine, "oom");
    add("container", 3, "dead", await endedOwner(), "oom");
    add("network", 4, "review-1", mine);
    const result = run("finish", String(process.pid));
    expect(result.stderr).toBe(
      "REVIEW OUT OF MEMORY: review-1-postgres hit its memory limit, so its test results are not valid\n",
    );
    expect(result.status).toBe(3);
    expect(left("container")).toEqual(["dead"]);
    expect(left("network")).toEqual([]);
  });

  test("the documented trap turns only a passing run into exit 3 after a memory kill", () => {
    const guide = readFileSync(path.resolve(import.meta.dir, "../skills/dsh-supervise/docs/review-runner.md"), "utf8");
    const trap = /^trap .* EXIT$/m.exec(guide)![0];
    const runner = `set -euo pipefail
containers="${SCRIPT}"; ${trap}
label="$(bash "$containers" label $$)"
mkdir "${dir}/container/${id(1)}"; cd "${dir}/container/${id(1)}"
echo postgres > name; printf %s "\${label#*=}" > label; [[ "$1" != oom ]] || touch oom
cd /; bash -c "exit $2"`;
    const exit = (...args: string[]) =>
      spawnSync("bash", ["-c", runner, "runner", ...args], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      }).status;
    expect([exit("oom", "0"), exit("oom", "7"), exit("fine", "0"), exit("fine", "7")]).toEqual([3, 7, 0, 7]);
    expect(left("container")).toEqual([]);
  });

  test("refuses a process that does not exist and bad usage", async () => {
    const pid = (await endedOwner()).split("/")[4];
    for (const args of [["label", pid], ["finish", pid], ["label"], ["label", "x"], ["clean", "x"], []]) {
      expect(run(...args).status).toBe(1);
    }
    expect(existsSync(path.join(dir, "calls"))).toBe(false);
  });
});
