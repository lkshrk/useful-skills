import { existsSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";

const USAGE = `usage: node scripts/watch_questions.ts [--ticket PREFIX]... [--state FILE] [--url-env NAME] [--key-env NAME]
  [--key-header NAME] [--namespace NAME] [--deployment NAME] [--interval SECONDS]
Prints one line per question a dsh worker asks a person, read from the control-plane log through the MCP gateway.
--url-env and --key-env name environment variables; never pass the key itself.`;
const TOOL = "flux-get_kubernetes_logs";
const PHRASE = "asks a person a question";
const QUESTION =
  /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\S*Z) .*?dsh-superagent ticket (?:(\S+) \((\w+)\)|(\w+)) in (\S+) asks a person a question( and goes on with its default)?/;
const REPORT_AFTER = 3;
const FIRST_LOOK_MS = 2 * 60_000;
const OVERLAP_MS = 60_000;
const KEPT_MS = 24 * 3600_000;
const REQUEST_MS = 20_000;

type Seen = { lastRead?: number; questions: string[] };
type Question = { key: string; ticket?: string; text: string };

/** An error whose text is safe to print: it never holds what the gateway or the HTTP client said. */
class GatewayError extends Error {}

const say = (line: string) => writeSync(1, `${line}\n`);

function parseReply(body: string, id: number): { result?: any; error?: unknown } {
  const messages = body.trimStart().startsWith("{")
    ? [body]
    : body.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n"));
  for (const message of messages) {
    if (!message.trim()) continue;
    const parsed = JSON.parse(message);
    if (parsed.id === id) return parsed;
  }
  throw new Error("no reply");
}

class Gateway {
  private session: Record<string, string> | undefined;
  private id = 0;
  private readonly url: string;
  private readonly auth: Record<string, string>;
  constructor(url: string, auth: Record<string, string>) {
    this.url = url;
    this.auth = auth;
  }

  async log(args: Record<string, unknown>): Promise<string> {
    try {
      if (!this.session) await this.open();
      const result = await this.call("tools/call", { name: TOOL, arguments: args });
      const text = (result?.content ?? []).map((part: { text?: string }) => part.text ?? "").join("\n");
      if (result?.isError || !/^logs:/m.test(text)) throw new GatewayError("the log tool failed");
      return text;
    } catch (error) {
      this.session = undefined;
      throw error;
    }
  }
  private async open(): Promise<void> {
    this.session = {};
    const result = await this.call("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "watch-questions", version: "1" },
    });
    this.session["mcp-protocol-version"] = String(result?.protocolVersion ?? "2025-06-18");
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  }
  private async call(method: string, params: object): Promise<any> {
    const id = ++this.id;
    const body = await this.post({ jsonrpc: "2.0", id, method, params });
    let reply;
    try { reply = parseReply(body, id); } catch { throw new GatewayError("the gateway sent an unreadable reply"); }
    if (reply.error) throw new GatewayError("the gateway refused the request");
    return reply.result;
  }
  private async post(message: object): Promise<string> {
    let response: Response, body: string;
    try {
      response = await fetch(this.url, {
        method: "POST", body: JSON.stringify(message), redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...this.session, ...this.auth },
      });
      body = await response.text();
    } catch { throw new GatewayError("the gateway is unreachable"); }
    if (response.status === 401 || response.status === 403) throw new GatewayError(`the gateway refused the key (HTTP ${response.status})`);
    if (!response.ok) throw new GatewayError(`the gateway answered HTTP ${response.status}`);
    const session = response.headers.get("mcp-session-id");
    if (session && this.session) this.session["mcp-session-id"] = session;
    return body;
  }
}

function questionsIn(log: string): Question[] {
  return log.split("\n").filter((line) => line.includes(PHRASE)).map((line) => {
    const match = QUESTION.exec(line);
    if (!match) {
      const at = /\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(line)?.[0] ?? "9999-01-01T00:00:00Z";
      return { key: `${at} unknown`, text: `a question line has an unknown form; read the control-plane log (${at})` };
    }
    const [, at, name, hash, bare, repository, goesOn = ""] = match;
    const ticket = name ?? bare;
    return { key: `${at} ${hash ?? bare}`, ticket, text: `${ticket} in ${repository} ${PHRASE}${goesOn} (${at})` };
  });
}

function loadSeen(file: string | undefined): Seen {
  if (!file || !existsSync(file)) return { questions: [] };
  try {
    const { lastRead, questions } = JSON.parse(readFileSync(file, "utf8"));
    if (typeof lastRead === "number" && Array.isArray(questions)) return { lastRead, questions };
  } catch { /* reported below */ }
  throw new GatewayError(`the state file ${file} is unreadable; delete it`);
}
function saveSeen(file: string | undefined, seen: Seen): void {
  if (!file) return;
  writeFileSync(`${file}.tmp`, JSON.stringify(seen));
  renameSync(`${file}.tmp`, file);
}

async function main(argv: string[]): Promise<number> {
  let options;
  try {
    options = parseArgs({ args: argv, options: {
      ticket: { type: "string", multiple: true, default: [] }, state: { type: "string" },
      "url-env": { type: "string", default: "MCP_GATEWAY_URL" }, "key-env": { type: "string", default: "LITELLM_API" },
      "key-header": { type: "string", default: "x-litellm-api-key" },
      namespace: { type: "string", default: "dsh-yawn" }, deployment: { type: "string", default: "dsh-yawn-control-plane" },
      interval: { type: "string", default: "30" },
    } }).values;
  } catch {
    say(`question watcher stopped: unknown or incomplete arguments`);
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const stop = (why: string) => { say(`question watcher stopped: ${why}`); return 2; };
  const url = process.env[options["url-env"]], key = process.env[options["key-env"]], interval = Number(options.interval) * 1000;
  if (!url) return stop("the variable named by --url-env is not set");
  if (!key) return stop("the variable named by --key-env is not set");
  if (!(interval > 0)) return stop("--interval needs a number of seconds");
  if (!URL.canParse(url) || !(new URL(url).protocol === "https:" || ["127.0.0.1", "localhost"].includes(new URL(url).hostname))) {
    return stop("the gateway address must be an https URL");
  }
  const gateway = new Gateway(url, { [options["key-header"]]: key });
  const seen = loadSeen(options.state);
  let failures = 0;
  for (;;) {
    const started = Date.now();
    const window = Math.min(seen.lastRead === undefined ? FIRST_LOOK_MS : started - seen.lastRead + OVERLAP_MS, KEPT_MS);
    try {
      const log = await gateway.log({ kind: "Deployment", name: options.deployment, namespace: options.namespace,
        grep: PHRASE, since: `${Math.ceil(window / 1000)}s`, limit: 500 });
      const fresh = questionsIn(log).filter(({ key: id }) => !seen.questions.includes(id));
      if (failures >= REPORT_AFTER) say("question watcher: the log can be read again");
      failures = 0;
      for (const { key: id, ticket, text } of fresh) {
        if (seen.questions.includes(id)) continue;
        seen.questions.push(id);
        if (!ticket || !options.ticket.length || options.ticket.some((prefix) => ticket.startsWith(prefix))) say(text);
      }
      seen.questions = seen.questions.filter((id) => started - Date.parse(id.split(" ")[0]!) < KEPT_MS + OVERLAP_MS);
      seen.lastRead = started;
      saveSeen(options.state, seen);
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      if (++failures === REPORT_AFTER) say(`question watcher: no log for ${failures} rounds, ${error.message}; questions may be missed`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, started + interval - Date.now())));
  }
}

if (import.meta.main ?? process.argv[1]?.endsWith("watch_questions.ts")) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    say(`question watcher stopped: ${error instanceof GatewayError ? error.message : "an internal error"}`);
    process.exit(1);
  });
}
