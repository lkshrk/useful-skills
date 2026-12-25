import { readFile } from "node:fs/promises";
import { validateIssue } from "./validate_issue";

type State = { status?: string; statusType?: string };
type Relation = { relationType: string; issue: State & { identifier: string } };
type Windowed<T> = T[] | { page: { hasMore: boolean }; items: T[] };

export type ExportedIssue = State & {
  identifier: string;
  title?: string;
  description?: string | null;
  delegate?: unknown;
  relations?: Windowed<Relation>;
};

export type Overlap = { a: string; b: string; files: [string, string][] };

export type Report = {
  ready: { id: string; title: string }[];
  notReady: { id: string; reasons: string[] }[];
  running: { id: string; filesUnknown: boolean }[];
  overlaps: Overlap[];
  suggested: string[];
};

const USAGE = "usage: bun scripts/ready_issues.ts --slots N [--require-design] FILE...";
const CLOSED = new Set(["completed", "canceled", "duplicate"]);

function intersects<T>(a: readonly T[], b: readonly T[], star: T, same: (x: T, y: T) => boolean): boolean {
  const ok = Array.from({ length: a.length + 1 }, () => new Array<boolean>(b.length + 1).fill(false));
  for (let i = a.length; i >= 0; i--) {
    for (let j = b.length; j >= 0; j--) {
      const skipA = i < a.length && ok[i + 1][j];
      const skipB = j < b.length && ok[i][j + 1];
      ok[i][j] =
        (i === a.length && j === b.length) ||
        ((a[i] === star || b[j] === star) && (skipA || skipB)) ||
        (i < a.length && j < b.length && same(a[i], b[j]) && ok[i + 1][j + 1]);
    }
  }
  return ok[0][0];
}

function expandBraces(glob: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(glob);
  if (!group) return [glob];
  const [before, after] = [glob.slice(0, group.index), glob.slice(group.index + group[0].length)];
  return group[1].split(",").flatMap((option) => expandBraces(before + option + after));
}

function pathSegments(path: string): string[] {
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  const mayBeDirectory = path.endsWith("/") || !/[*?]/.test(segments.at(-1) ?? "");
  return mayBeDirectory ? [...segments, "**"] : segments;
}

const sameChar = (x: string, y: string) => x === y || x === "?" || y === "?";
const sameSegment = (x: string, y: string) => intersects([...x], [...y], "*", sameChar);

export function pathsOverlap(a: string, b: string): boolean {
  // Linear escapes Markdown characters in text outside code spans.
  const variants = (entry: string) => expandBraces(entry.replace(/\\([*_[\]{}])/g, "$1")).map(pathSegments);
  return variants(a).some((x) => variants(b).some((y) => intersects(x, y, "**", sameSegment)));
}

function requireField<K extends keyof ExportedIssue>(issue: ExportedIssue, key: K): NonNullable<ExportedIssue[K]> {
  const value = issue[key];
  if (value === undefined || value === null) throw new Error(`${issue.identifier}: the export has no ${key}`);
  return value as NonNullable<ExportedIssue[K]>;
}

function relationsOf(issue: ExportedIssue): Relation[] {
  const relations = requireField(issue, "relations");
  if (Array.isArray(relations)) return relations;
  if (relations.page.hasMore) throw new Error(`${issue.identifier}: the export has only a part of the relations`);
  return relations.items;
}

function largestSet(ids: readonly string[], slots: number, collide: (a: string, b: string) => boolean): string[] {
  let best: string[] = [];
  const extend = (chosen: string[], candidates: readonly string[]): void => {
    if (chosen.length > best.length) best = chosen;
    for (const [i, id] of candidates.entries()) {
      if (best.length >= slots || chosen.length + candidates.length - i <= best.length) return;
      extend([...chosen, id], candidates.slice(i + 1).filter((other) => !collide(id, other)));
    }
  };
  extend([], ids);
  return best;
}

export function readyIssues(issues: readonly ExportedIssue[], slots: number, requireDesign = false): Report {
  const byId = new Map(issues.map((i) => [i.identifier, i]));
  const report: Report = { ready: [], notReady: [], running: [], overlaps: [], suggested: [] };
  const files = new Map<string, string[]>();

  for (const issue of byId.values()) {
    const id = issue.identifier;
    const type = requireField(issue, "statusType");
    if (CLOSED.has(type)) continue;
    if (issue.description === undefined) throw new Error(`${id}: the export has no description`);
    if (issue.delegate === undefined) throw new Error(`${id}: the export has no delegate`);
    const result = validateIssue(issue.description ?? "", { allowNoDesign: !requireDesign });
    const paths = result.ok ? result.issue.files : result.files;

    if (type === "started" || issue.delegate !== null) {
      const filesUnknown = !result.ok && result.errors.some((e) => e.section === "Files");
      report.running.push({ id, filesUnknown });
      files.set(id, paths);
      continue;
    }

    const reasons: string[] = [];
    if (requireField(issue, "status") !== "Todo") reasons.push(`status ${issue.status}`);
    for (const relation of relationsOf(issue)) {
      if (relation.relationType !== "blockedBy") continue;
      const blocker = byId.get(relation.issue.identifier) ?? relation.issue;
      if (!CLOSED.has(blocker.statusType ?? "")) {
        reasons.push(`blocked by ${blocker.identifier} (${blocker.status ?? "state not in the export"})`);
      }
    }
    if (!result.ok) reasons.push(...result.errors.map((e) => `invalid: ${e.message}`));
    if (reasons.length > 0) {
      report.notReady.push({ id, reasons });
      continue;
    }
    report.ready.push({ id, title: issue.title ?? "" });
    files.set(id, paths);
  }

  const ready = report.ready.map((r) => r.id);
  const running = report.running.map((r) => r.id);
  for (const [i, a] of ready.entries()) {
    for (const b of [...ready.slice(i + 1), ...running]) {
      const shared = files.get(a)!.flatMap((x) =>
        files.get(b)!.filter((y) => pathsOverlap(x, y)).map((y): [string, string] => [x, y]),
      );
      if (shared.length > 0) report.overlaps.push({ a, b, files: shared });
    }
  }
  const collide = (a: string, b: string) => report.overlaps.some((o) => (o.a === a && o.b === b) || (o.a === b && o.b === a));
  report.suggested = largestSet(ready.filter((id) => !running.some((r) => collide(id, r))), slots, collide);
  return report;
}

export function parseExport(text: string, source: string): { issues: ExportedIssue[]; hasMore: boolean } {
  const data = JSON.parse(text);
  const issues = Array.isArray(data) ? data : (data?.entities ?? data?.issues);
  if (!Array.isArray(issues)) throw new Error(`${source}: expected a list of issues, or one under "entities" or "issues"`);
  for (const issue of issues) {
    if (typeof issue?.identifier !== "string") throw new Error(`${source}: an entry has no identifier`);
    if (issue.description != null && typeof issue.description !== "string") {
      throw new Error(`${source}: ${issue.identifier} has only a part of its description`);
    }
  }
  return { issues, hasMore: data.page?.hasMore === true };
}

export function formatReport(report: Report, slots: number): string {
  const list = (title: string, lines: string[]) => [title, ...(lines.length > 0 ? lines : ["none"]).map((l) => `  ${l}`)];
  return [
    ...list("Ready:", report.ready.map((r) => `${r.id} ${r.title}`.trim())),
    ...list("Not ready:", report.notReady.map((n) => `${n.id}: ${n.reasons.join("; ")}`)),
    ...list(
      "In progress or delegated:",
      report.running.map((r) => (r.filesUnknown ? `${r.id}: ## Files is not fully readable, check its overlaps by hand` : r.id)),
    ),
    ...list(
      "Overlapping files:",
      report.overlaps.map((o) => `${o.a} and ${o.b}: ${o.files.map(([x, y]) => (x === y ? x : `${x} with ${y}`)).join(", ")}`),
    ),
    ...list(`Suggestion for ${slots} free slot${slots === 1 ? "" : "s"}:`, report.suggested),
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf("--slots");
  const slots = at >= 0 ? argv[at + 1] : undefined;
  const rest = argv.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  const sources = rest.filter((a) => a !== "--require-design");
  if (!/^\d+$/.test(slots ?? "") || sources.length === 0 || sources.some((s) => s.startsWith("--"))) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    const merged = new Map<string, ExportedIssue>();
    for (const source of sources) {
      const { issues, hasMore } = parseExport(await readFile(source, "utf8"), source);
      if (hasMore) process.stderr.write(`${source}: warning: one page of a longer list; pass the other pages too\n`);
      for (const issue of issues) merged.set(issue.identifier, { ...merged.get(issue.identifier), ...issue });
    }
    const report = readyIssues([...merged.values()], Number(slots), rest.includes("--require-design"));
    process.stdout.write(`${formatReport(report, Number(slots))}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
}

if (import.meta.main ?? process.argv[1]?.endsWith("ready_issues.ts")) {
  process.exit(await main(process.argv.slice(2)));
}
