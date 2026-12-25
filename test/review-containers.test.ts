import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "../skills/dsh-supervise/scripts/review_containers.sh");

describe.if(process.platform === "linux")("review_containers.sh", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "review-containers-"));
    writeFileSync(
      path.join(dir, "docker"),
      `#!/usr/bin/env bash
case "$1 $2" in
  "ps -a") [[ "$*" == *"--filter label=dsh-review.owner "* ]] && cat "${dir}/containers" ;;
  "network ls") [[ "$*" == *"--filter label=dsh-review.owner "* ]] && cat "${dir}/networks" ;;
  *" rm") echo "$*" >> "${dir}/removed"; [[ "$*" != *stuck* ]] ;;
  *) exit 9 ;;
esac
`,
    );
    chmodSync(path.join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true }));

  const run = (...args: string[]) =>
    spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });

  const ownerOf = (pid: number) => run("label", String(pid)).stdout.trim().replace(/^dsh-review\.owner=/, "");

  const clean = (containers: string[], networks: string[] = []) => {
    const lines = (l: string[]) => l.map((x) => `${x}\n`).join("");
    writeFileSync(path.join(dir, "containers"), lines(containers));
    writeFileSync(path.join(dir, "networks"), lines(networks));
    rmSync(path.join(dir, "removed"), { force: true });
    const result = run("clean");
    const log = path.join(dir, "removed");
    return { ...result, removed: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
  };

  async function endedOwner(): Promise<string> {
    const child = spawn("sleep", ["60"]);
    const owner = ownerOf(child.pid!);
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.kill("SIGKILL");
    await closed;
    return owner;
  }

  test("removes the containers and networks of a killed run and keeps those of a running one", async () => {
    const ended = await endedOwner();
    const running = ownerOf(process.pid);
    const result = clean([`c1 dead ${ended}`, `c2 alive ${running}`], [`n1 dead ${ended}`, `n2 alive ${running}`]);
    expect(result.removed).toEqual(["container rm -f c1", "network rm -f n1"]);
    expect(result.status).toBe(0);
  });

  test("a reused process id does not keep a leftover", () => {
    const owner = ownerOf(process.pid).replace(/\d+$/, "1");
    expect(clean([`c1 reused ${owner}`]).removed).toEqual(["container rm -f c1"]);
  });

  test("leaves what it cannot attribute", async () => {
    const [boot, namespace, uid, pid, start] = (await endedOwner()).split("/");
    const owners = [
      ["other-boot", namespace, uid, pid, start],
      [boot, "1", uid, pid, start],
      [boot, namespace, "99999", pid, start],
      [boot, namespace, uid, "", start],
      [boot, namespace, uid, pid],
      ["garbage"],
    ].map((o) => o.join("/"));
    const result = clean([...owners.map((o, i) => `c${i} name${i} ${o}`), "c9 nolabel"]);
    expect(result.removed).toEqual([]);
    expect(result.stderr.match(/cannot tell whether its review still runs/g)).toHaveLength(7);
    expect(result.status).toBe(0);
  });

  test("a failed removal is reported and does not stop the others", async () => {
    const ended = await endedOwner();
    const result = clean([`stuck s ${ended}`, `c2 dead ${ended}`]);
    expect(result.removed).toEqual(["container rm -f stuck", "container rm -f c2"]);
    expect(result.stderr).toContain("could not remove container s");
  });

  test("refuses a label for a process that does not exist", async () => {
    const pid = (await endedOwner()).split("/")[3];
    expect(run("label", pid).status).toBe(1);
    expect(run("label").status).toBe(1);
  });
});
