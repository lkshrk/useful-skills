import { readFile } from "node:fs/promises";
import { validateIssue } from "./validate_issue";

type State = { identifier: string; status?: string; statusType?: string };
type Relation = { relationType?: string; issue: State };
type Windowed<T> = T[] | { page: { hasMore: boolean }; items: T[] };

export type ExportedIssue = State & {
  title?: string;
  description?: string | null;
  priority?: string;
  delegate?: unknown;
  archivedAt?: string | null;
  trashed?: boolean;
  relations?: Windowed<Relation>;
  subIssues?: Windowed<State>;
};

type Page = { offset: number; count: number; hasMore: boolean };

export type Overlap = { a: string; b: string; files: [string, string][] };

export type Report = {
  ready: { id: string; title: string; priority: string; dropped: string[]; unclearFiles: string[] }[];
  notReady: { id: string; reasons: string[] }[];
  running: { id: string; unclearFiles: string[] }[];
  overlaps: Overlap[];
  suggested: string[];
  leftOut: { id: string; above: string[] }[];
};

const USAGE = "usage: bun scripts/ready_issues.ts --slots N --states FILE [--states FILE]... [--require-design] [FILE...]";
const PRIORITIES = ["Urgent", "High", "Medium", "Low", "No priority"];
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

const FILE_NAME = /[^./]\.[A-Za-z]\w*$/;

const segmentsOf = (path: string) => path.split("/").filter((s) => s !== "" && s !== ".");
const withContents = (path: string) => (FILE_NAME.test(path) ? segmentsOf(path) : [...segmentsOf(path), "**"]);
const isBelow = (path: string[], parent: string[]) => parent.every((segment, i) => segment === path[i]);

const sameChar = (x: string, y: string) => x === y || x === "?" || y === "?";
const sameSegment = (x: string, y: string) => intersects([...x], [...y], "*", sameChar);

function entriesOverlap(a: string, b: string): boolean {
  const [x, y] = [segmentsOf(a), segmentsOf(b)];
  return isBelow(x, y) || isBelow(y, x) || intersects(withContents(a), withContents(b), "**", sameSegment);
}

export function pathsOverlap(a: string, b: string): boolean {
  // Linear escapes Markdown characters in text outside code spans.
  const variants = (entry: string) => expandBraces(entry.replace(/\\([*_[\]{}])/g, "$1"));
  return variants(a).some((x) => variants(b).some((y) => entriesOverlap(x, y)));
}

function requireField<K extends keyof ExportedIssue>(issue: ExportedIssue, key: K): NonNullable<ExportedIssue[K]> {
  const value = issue[key];
  if (value === undefined || value === null) throw new Error(`${issue.identifier}: the export has no ${key}`);
  return value as NonNullable<ExportedIssue[K]>;
}

function relationsOf(issue: ExportedIssue): Relation[] {
  const relations = requireField(issue, "relations");
  if (!Array.isArray(relations) && relations.page.hasMore) {
    throw new Error(`${issue.identifier}: the export has only a part of the relations`);
  }
  const items = Array.isArray(relations) ? relations : relations.items;
  if (items.some((r) => !r.relationType)) throw new Error(`${issue.identifier}: a relation has no relationType`);
  return items;
}

function subIssueReason(issue: ExportedIssue): string | undefined {
  const subIssues = requireField(issue, "subIssues");
  const items = Array.isArray(subIssues) ? subIssues : subIssues.items;
  if (items.length === 0) return undefined;
  const open = items.filter((s) => !CLOSED.has(s.statusType ?? ""));
  if (open.length > 0) return `has open sub-issues (${open.map((s) => s.identifier).join(", ")})`;
  if (!Array.isArray(subIssues) && subIssues.page.hasMore) return "has sub-issues";
  return "all its sub-issues are closed, so dsh would close it without work";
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

export function readyIssues(
  states: readonly ExportedIssue[],
  descriptions: readonly ExportedIssue[],
  slots: number,
  requireDesign = false,
): Report {
  const byId = new Map(states.map((i) => [i.identifier, i]));
  const described = new Map(descriptions.map((i) => [i.identifier, i]));
  const report: Report = { ready: [], notReady: [], running: [], overlaps: [], suggested: [], leftOut: [] };
  const files = new Map<string, string[]>();
  const undescribed: string[] = [];

  for (const issue of byId.values()) {
    const id = issue.identifier;
    const type = requireField(issue, "statusType");
    if (CLOSED.has(type)) continue;
    if (issue.trashed || issue.archivedAt) {
      report.notReady.push({ id, reasons: [issue.trashed ? "in the trash" : "archived"] });
      continue;
    }
    if (issue.delegate === undefined) throw new Error(`${id}: the export has no delegate`);
    const description = issue.description === undefined ? described.get(id)?.description : issue.description;
    if (description === undefined) {
      undescribed.push(id);
      continue;
    }
    const result = validateIssue(description ?? "", { allowNoDesign: !requireDesign });
    files.set(id, result.ok ? result.issue.files : result.files);

    if (type === "started" || issue.delegate !== null) {
      const problems = result.ok ? [] : result.errors.filter((e) => e.section === "Files").map((e) => e.message);
      report.running.push({ id, unclearFiles: [...result.unclearFiles, ...problems] });
      continue;
    }

    const reasons: string[] = [];
    if (requireField(issue, "status") !== "Todo") reasons.push(`status ${issue.status}`);
    const subIssues = subIssueReason(issue);
    if (subIssues) reasons.push(subIssues);
    const dropped: string[] = [];
    for (const relation of relationsOf(issue)) {
      if (relation.relationType !== "blockedBy") continue;
      const blocker = byId.get(relation.issue.identifier) ?? relation.issue;
      const state = `${blocker.identifier} (${blocker.status ?? "state not in the export"})`;
      if (!CLOSED.has(blocker.statusType ?? "")) reasons.push(`blocked by ${state}`);
      else if (blocker.statusType !== "completed") dropped.push(state);
    }
    if (!result.ok) reasons.push(...result.errors.map((e) => `invalid: ${e.message}`));
    if (reasons.length > 0) {
      report.notReady.push({ id, reasons });
      continue;
    }
    const priority = requireField(issue, "priority");
    if (!PRIORITIES.includes(priority)) throw new Error(`${id}: unknown priority '${priority}'`);
    const title = issue.title ?? described.get(id)?.title ?? "";
    report.ready.push({ id, title, priority, dropped, unclearFiles: result.unclearFiles });
  }
  if (undescribed.length > 0) throw new Error(`no description exported for ${undescribed.join(", ")}`);
  for (const id of described.keys()) {
    if (!byId.has(id)) report.notReady.push({ id, reasons: ["state unknown: not in the current list (closed or moved?)"] });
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
  const candidates = report.ready.filter((r) => r.unclearFiles.length === 0 && !running.some((id) => collide(r.id, id)));
  report.suggested = largestSet(candidates.map((r) => r.id), slots, collide);
  const rank = new Map(report.ready.map((r) => [r.id, PRIORITIES.indexOf(r.priority)]));
  for (const id of ready.filter((r) => !report.suggested.includes(r))) {
    const above = report.suggested.filter((s) => rank.get(id)! < rank.get(s)!);
    if (above.length > 0) report.leftOut.push({ id, above });
  }
  return report;
}

export function parseExport(text: string, source: string): { issues: ExportedIssue[]; page?: Page } {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${source}: not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  const issues = Array.isArray(data) ? data : (data?.entities ?? data?.issues);
  if (!Array.isArray(issues)) throw new Error(`${source}: expected a list of issues, or one under "entities" or "issues"`);
  for (const issue of issues) {
    if (typeof issue?.identifier !== "string") throw new Error(`${source}: an entry has no identifier`);
    if (issue.description != null && typeof issue.description !== "string") {
      throw new Error(`${source}: ${issue.identifier} has only a part of its description`);
    }
  }
  return { issues, page: data.page };
}

function requireAllPages(files: readonly { source: string; page?: Page }[]): void {
  const pages = files.flatMap((f) => (f.page ? [f.page] : []));
  for (const { source, page } of files) {
    if (page?.hasMore && !pages.some((p) => p.offset === page.offset + page.count)) {
      throw new Error(`${source}: the list goes on after this page; pass the next page too`);
    }
    if (page?.offset && !pages.some((p) => p.offset + p.count === page.offset)) {
      throw new Error(`${source}: the list starts before this page; pass the earlier page too`);
    }
  }
}

export function formatReport(report: Report, slots: number): string {
  const list = (title: string, lines: string[]) => [title, ...(lines.length > 0 ? lines : ["none"]).map((l) => `  ${l}`)];
  return [
    ...list("Ready:", report.ready.map((r) =>
      [
        `${r.id} [${r.priority}] ${r.title}`.trim(),
        ...(r.dropped.length > 0 ? [`blockers counted as closed: ${r.dropped.join(", ")}`] : []),
        ...(r.unclearFiles.length > 0 ? [`files unknown, not suggested: ${r.unclearFiles.join(" | ")}`] : []),
      ].join("; "),
    )),
    ...list("Not ready:", report.notReady.map((n) => `${n.id}: ${n.reasons.join("; ")}`)),
    ...list(
      "In progress or delegated:",
      report.running.map((r) => 
        r.unclearFiles.length > 0
          ? `${r.id}: warning: files unknown, check its overlaps by hand: ${r.unclearFiles.join(" | ")}`
          : r.id,
      ),
    ),
    ...list(
      "Overlapping files:",
      report.overlaps.map((o) => `${o.a} and ${o.b}: ${o.files.map(([x, y]) => (x === y ? x : `${x} with ${y}`)).join(", ")}`),
    ),
    ...list(`Suggestion for ${slots} free slot${slots === 1 ? "" : "s"}:`, report.suggested),
    ...report.leftOut.map((l) => `  Left out although of higher priority than ${l.above.join(", ")}: ${l.id}`),
  ].join("\n");
}

type Args = { slots: number; states: string[]; descriptions: string[]; requireDesign: boolean };

function parseArgs(argv: readonly string[]): Args | undefined {
  const args: Args = { slots: Number.NaN, states: [], descriptions: [], requireDesign: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--require-design") args.requireDesign = true;
    else if (arg === "--slots" && /^\d+$/.test(argv[i + 1] ?? "")) args.slots = Number(argv[++i]);
    else if (arg === "--states" && argv[i + 1] && !argv[i + 1].startsWith("--")) args.states.push(argv[++i]);
    else if (arg.startsWith("--")) return undefined;
    else args.descriptions.push(arg);
  }
  return Number.isNaN(args.slots) || args.states.length === 0 ? undefined : args;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    const load = (sources: string[]) =>
      Promise.all(sources.map(async (source) => ({ source, ...parseExport(await readFile(source, "utf8"), source) })));
    const states = await load(args.states);
    requireAllPages(states);
    const descriptions = await load(args.descriptions);
    const issues = (files: typeof states) => files.flatMap((f) => f.issues);
    const report = readyIssues(issues(states), issues(descriptions), args.slots, args.requireDesign);
    process.stdout.write(`${formatReport(report, args.slots)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
}

if (import.meta.main ?? process.argv[1]?.endsWith("ready_issues.ts")) {
  process.exit(await main(process.argv.slice(2)));
}
