import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "..", "scripts", "watch_questions.ts");
const KEY = "sk-test-secret-4711";
const HASH = "e8d1f689c60451bbe3b1e274b7151b9f";
const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString().replace(/\.\d+/, "");
const line = (id: string, time: string, rest = "") =>
  `${time} dsh-superagent ticket ${id} (${HASH}) in o/r asks a person a question${rest}; load: o/r 1 running, 0 queued`;
const LATER = " and goes on with its default";

type Mode = "ok" | "refused" | "down" | "tool-error" | "garbage" | "echo";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function gateway() {
  const g = { lines: [] as string[], mode: "ok" as Mode, rounds: 0, calls: [] as { name: string; arguments: Record<string, unknown> }[], methods: new Set<string>(), url: "" };
  const server = Bun.serve({ port: 0, async fetch(request) {
    const message = await request.json() as { id?: number; method: string; params: any };
    g.methods.add(message.method);
    if (message.method === "initialize" || message.method === "tools/call") g.rounds++;
    const sent = request.headers.get("x-litellm-api-key");
    if (g.mode === "down") return new Response("bad", { status: 502 });
    if (g.mode === "echo") return new Response(`no such key ${sent}`, { status: 500, statusText: `key ${sent}` });
    if (g.mode === "refused" || sent !== KEY) return new Response(`invalid key ${sent}`, { status: 401 });
    if (g.mode === "garbage") return new Response(`oops ${sent}`);
    const reply = (result: object, headers = {}) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
      { headers: { "content-type": "text/event-stream", ...headers } });
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18" }, { "mcp-session-id": "s1" });
    if (message.method !== "tools/call") return new Response(null, { status: 202 });
    if (request.headers.get("mcp-session-id") !== "s1") return new Response("no session", { status: 404 });
    g.calls.push(message.params);
    if (g.mode === "tool-error") return reply({ isError: true, content: [{ type: "text", text: `failed for ${sent}` }] });
    const logs = g.lines.length ? `|\n${g.lines.map((l) => `  ${l}`).join("\n")}` : "no log entries newer than 90s matching the grep expression";
    return reply({ content: [{ type: "text", text: `kind: Deployment\nlogs: ${logs}\ntruncated: false\n` }] });
  } });
  g.url = `http://127.0.0.1:${server.port}/mcp/`;
  cleanups.push(() => { server.stop(true); });
  return g;
}

function watch(url: string, args: string[] = [], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, SCRIPT, "--interval", "0.02", ...args], {
    env: { ...process.env, MCP_GATEWAY_URL: url, LITELLM_API: KEY, ...env }, stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => { child.kill(); });
  let out = "", err = "";
  const drain = async (stream: ReadableStream<Uint8Array>, add: (text: string) => void) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) add(decoder.decode(chunk));
  };
  const drained = Promise.all([drain(child.stdout, (t) => { out += t; }), drain(child.stderr, (t) => { err += t; })]);
  return { child, drained, all: () => out + err, lines: () => out.split("\n").filter(Boolean) };
}
async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 4000; !done();) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}
const rounds = async (g: ReturnType<typeof gateway>, n = 4) => { const target = g.rounds + n; await until(() => g.rounds >= target); await Bun.sleep(30); };

describe("question watcher", () => {
  test("prints one line per question, also when windows overlap or the control plane restarts, and is silent otherwise", async () => {
    const g = gateway(), w = watch(g.url);
    await rounds(g);
    expect(w.all()).toBe("");
    const first = at(20), second = at(10);
    g.lines = [line("CIV-1", first)];
    await until(() => w.lines().length === 1);
    await rounds(g);
    g.lines = [line("CIV-1", first), line("CIV-1", second, LATER)];
    await until(() => w.lines().length === 2);
    g.lines = [`[dsh-yawn-control-plane-a/control-plane] ${line("CIV-1", first)}`, `[dsh-yawn-control-plane-b/control-plane] ${line("CIV-1", second, LATER)}`];
    await rounds(g);
    g.lines = [];
    await rounds(g);
    expect(w.lines()).toEqual([`CIV-1 in o/r asks a person a question (${first})`, `CIV-1 in o/r asks a person a question${LATER} (${second})`]);
  });

  test("calls only the log tool, for the control plane and a short window", async () => {
    const g = gateway();
    watch(g.url);
    await rounds(g, 6);
    expect([...g.methods].sort()).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(new Set(g.calls.map((call) => call.name))).toEqual(new Set(["flux-get_kubernetes_logs"]));
    expect(g.calls[0]!.arguments).toMatchObject({ kind: "Deployment", name: "dsh-yawn-control-plane", namespace: "dsh-yawn", since: "120s" });
    expect(g.calls.at(-1)!.arguments.since).toMatch(/^6[01]s$/);
  });

  test("reports only the tickets of its prefixes", async () => {
    const g = gateway(), w = watch(g.url, ["--ticket", "CIV-", "--ticket", "XXX-"]);
    g.lines = [line("ROU-1", at(9)), line("CIV-2", at(8)), `${at(7)} dsh-superagent ticket ${HASH} in o/r asks a person a question`, line("XXX-3", at(6))];
    await until(() => w.lines().length === 2);
    await rounds(g);
    expect(w.lines().map((l) => l.split(" ")[0])).toEqual(["CIV-2", "XXX-3"]);
  });

  test("names an outage and its end once each, and then prints what was asked meanwhile", async () => {
    const g = gateway(), w = watch(g.url);
    await rounds(g);
    g.mode = "down";
    await rounds(g, 8);
    expect(w.lines()).toEqual(["question watcher: no log for 3 rounds, the gateway answered HTTP 502; questions may be missed"]);
    g.lines = [line("CIV-1", at(1))];
    g.mode = "ok";
    await until(() => w.lines().length === 3);
    await rounds(g);
    expect(w.lines().slice(1)).toEqual(["question watcher: the log can be read again", expect.stringMatching(/^CIV-1 /)]);
  });

  test("does not mention one failed request", async () => {
    const g = gateway(), w = watch(g.url, ["--interval", "0.2"]);
    await rounds(g, 2);
    g.mode = "down";
    const failed = g.rounds;
    await until(() => g.rounds > failed);
    g.mode = "ok";
    await rounds(g, 4);
    expect(w.all()).toBe("");
  });

  test("reports an address nobody answers", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() }), url = `http://127.0.0.1:${server.port}/`;
    server.stop(true);
    const w = watch(url);
    await until(() => w.lines().length === 1);
    expect(w.lines()[0]).toContain("the gateway is unreachable");
  });

  test("never shows the key, whatever the gateway answers", async () => {
    for (const [mode, says] of [["refused", "refused the key (HTTP 401)"], ["tool-error", "the log tool failed"], ["garbage", "unreadable reply"], ["echo", "HTTP 500"]] as const) {
      const g = gateway(), state = path.join(mkdtempSync(path.join(tmpdir(), "watch-")), "state.json");
      cleanups.push(() => { rmSync(path.dirname(state), { recursive: true, force: true }); });
      await Bun.write(state, JSON.stringify({ lastRead: Date.now(), questions: [] }));
      g.mode = mode;
      const w = watch(g.url, ["--state", state]);
      await until(() => w.lines().length === 1);
      expect(w.lines()[0]).toContain(says);
      expect(w.all() + readFileSync(state, "utf8")).not.toContain(KEY);
    }
  });

  test("a watcher started again with the same state file repeats nothing and reads back to the last round", async () => {
    const g = gateway(), dir = mkdtempSync(path.join(tmpdir(), "watch-")), state = path.join(dir, "state.json");
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
    g.lines = [line("CIV-1", at(20))];
    const first = watch(g.url, ["--state", state]);
    await until(() => first.lines().length === 1 && existsSync(state));
    first.child.kill();
    await first.child.exited;
    const { questions } = JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(state, JSON.stringify({ lastRead: Date.now() - 600_000, questions }));
    g.lines.push(line("CIV-2", at(5)));
    g.calls = [];
    const again = watch(g.url, ["--state", state]);
    await until(() => again.lines().length === 1);
    await rounds(g);
    expect(again.lines()).toEqual([expect.stringMatching(/^CIV-2 /)]);
    expect(g.calls[0]!.arguments.since).toMatch(/^66\ds$/);
  });

  test("says why it cannot start", async () => {
    for (const [env, args, why] of [[{ LITELLM_API: "" }, [], "--key-env"], [{ MCP_GATEWAY_URL: "" }, [], "--url-env"],
      [{ MCP_GATEWAY_URL: "http://example.com/mcp" }, [], "https"], [{}, ["--key", KEY], "arguments"]] as const) {
      const w = watch("http://127.0.0.1:1/", [...args], env);
      expect(await w.child.exited).toBe(2);
      await w.drained;
      expect(w.lines()).toEqual([expect.stringContaining(why)]);
      expect(w.all()).not.toContain(KEY);
    }
  });

  test("runs with plain Node", () => {
    const { stdout, status } = spawnSync("node", [SCRIPT], { encoding: "utf8", env: { ...process.env, MCP_GATEWAY_URL: "" } });
    expect(stdout).toBe("question watcher stopped: the variable named by --url-env is not set\n");
    expect(status).toBe(2);
  });

  test("mentions a question line it cannot read once, and still prints the others", async () => {
    const g = gateway(), w = watch(g.url, ["--ticket", "CIV-"]);
    g.lines = ["a ticket asks a person a question", `${at(9)} it asks a person a question`, line("CIV-2", at(8))];
    await until(() => w.lines().length === 3);
    await rounds(g);
    expect(w.lines()).toEqual([expect.stringContaining("unknown form"), expect.stringContaining("unknown form"), expect.stringMatching(/^CIV-2 /)]);
  });
});
