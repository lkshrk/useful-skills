import { readFile } from "node:fs/promises";

export type IssueSectionKey =
  | "goal"
  | "why"
  | "design"
  | "interfacesIn"
  | "interfacesOut"
  | "files"
  | "constraints"
  | "outOfScope"
  | "acceptance"
  | "tests"
  | "verify";

export type IssueErrorCode =
  | "missing_section"
  | "duplicate_section"
  | "unknown_section"
  | "empty_section"
  | "none_not_allowed"
  | "no_items"
  | "not_list_item"
  | "bad_path"
  | "no_link"
  | "no_commands";

export type IssueError = { code: IssueErrorCode; section?: string; message: string };

export type IssueWarningCode = "mixed_workflow_files" | "undated_decision";

export type IssueWarning = { code: IssueWarningCode; section: string; message: string };

export type ParsedIssue = {
  sections: Record<IssueSectionKey, string>;
  designLinks: string[];
  files: string[];
  acceptance: string[];
  tests: string[];
  verify: string[];
};

export type IssueOptions = { allowNoDesign?: boolean };

export type IssueResult = { warnings: IssueWarning[]; unclearFiles: string[] } & (
  | { ok: true; issue: ParsedIssue }
  | { ok: false; errors: IssueError[]; files: string[] }
);

export const ISSUE_SECTIONS: readonly { key: IssueSectionKey; heading: string; none: boolean }[] = [
  { key: "goal", heading: "Goal", none: false },
  { key: "why", heading: "Why", none: false },
  { key: "design", heading: "Design excerpt", none: false },
  { key: "interfacesIn", heading: "Interfaces in", none: true },
  { key: "interfacesOut", heading: "Interfaces out", none: true },
  { key: "files", heading: "Files", none: false },
  { key: "constraints", heading: "Constraints", none: true },
  { key: "outOfScope", heading: "Out of scope", none: true },
  { key: "acceptance", heading: "Acceptance criteria", none: false },
  { key: "tests", heading: "Tests expected", none: false },
  { key: "verify", heading: "Verify", none: false },
];

const USAGE = "usage: bun scripts/validate_issue.ts FILE [--require-design]";
const NO_COMMANDS = "no commands (use a fenced block or one inline-code command per list item)";
const FENCE = /^\s{0,3}(```|~~~)/;
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/;
const NONE = /^none\.?$/i;
const WORKFLOW_FILE = /^(?:\.\/)?\.github\/workflows\//;
const OWNER_DECISION = /^[\W_]*owner decision[*_`\s]*(?:\([^)]*\)[*_`\s]*)?:/i;
const ISO_DATE = /\d{4}-\d{2}-\d{2}/;
const LINK = /\]\((https?:\/\/[^)\s]+)\)|(?<!\()(https?:\/\/[^\s)>\]]+)/g;

type RawSection = { heading: string; lines: string[] };

function splitSections(description: string): RawSection[] {
  const text = description.replace(/<!--[\s\S]*?-->/g, "");
  const out: RawSection[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (marker && (fence === null || fence === marker)) fence = fence === null ? marker : null;
    const heading = fence === null && !marker ? /^## +(.+?)\s*#*\s*$/.exec(line)?.[1] : undefined;
    if (heading) out.push({ heading, lines: [] });
    else out.at(-1)?.lines.push(line);
  }
  return out;
}

function normalize(heading: string): string {
  return heading.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
}

function listItems(lines: readonly string[]): string[] {
  const items: string[] = [];
  let fence = false;
  for (const line of lines) {
    if (FENCE.test(line)) fence = !fence;
    const item = fence ? undefined : LIST_ITEM.exec(line)?.[1];
    if (item) items.push(item.replace(/^\[[ xX]\]\s+/, "").trim());
  }
  return items;
}

function listItemBlocks(lines: readonly string[]): string[] {
  const blocks: string[] = [];
  let open: { indent: number; index: number }[] = [];
  let fence = false;
  let afterBlank = false;
  for (const line of lines) {
    const marker = FENCE.test(line);
    const indent = line.search(/\S/);
    const item = fence || marker ? undefined : LIST_ITEM.exec(line)?.[1];
    if (indent >= 0 && !fence && (item !== undefined || afterBlank)) open = open.filter((o) => o.indent < indent);
    for (const o of open) blocks[o.index] += `\n${line.trim()}`;
    if (item !== undefined) {
      open.push({ indent, index: blocks.length });
      blocks.push(item.replace(/^\[[ xX]\]\s+/, "").trim());
    }
    if (marker) fence = !fence;
    afterBlank = indent < 0;
  }
  return blocks;
}

function fileEntry(item: string): string {
  return /^`([^`]+)`/.exec(item)?.[1]?.trim() ?? item.split(/\s+/)[0] ?? "";
}

function namesOnePath(item: string): boolean {
  const span = /^`([^`]+)`/.exec(item);
  const path = span?.[1]?.trim() ?? fileEntry(item);
  const rest = item.slice(span?.[0].length ?? path.length).replace(/<[^>]*>|https?:\/\/\S+/g, "");
  if (path === "" || /[\s<>"|`]|\]\(|[,;:]$|^\*\*[^*/]/.test(path) || /,/.test(path.replace(/\{[^{}]*\}/g, ""))) return false;
  if (rest.includes("`") || /\/[^\s/]*\.[A-Za-z]\w*/.test(rest)) return false;
  return span !== null || /[./*]/.test(path) || rest.trim() === "" || /^\s+[(–—-]/.test(rest);
}

function pathProblem(path: string): string | undefined {
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:[\\/]/.test(path)) return "is absolute";
  if (path.split(/[\\/]/).includes("..")) return "leaves the repository";
  return undefined;
}

function commands(lines: readonly string[]): string[] {
  const out: string[] = [];
  let fence = false;
  for (const line of lines) {
    if (FENCE.test(line)) {
      fence = !fence;
      continue;
    }
    const trimmed = line.trim();
    if (fence) {
      if (trimmed !== "" && !/^#(\s|$)/.test(trimmed)) out.push(trimmed);
      continue;
    }
    const code = /^`([^`]+)`$/.exec(LIST_ITEM.exec(line)?.[1]?.trim() ?? "")?.[1]?.trim();
    if (code) out.push(code);
  }
  return out;
}

function issueWarnings(files: readonly string[], constraints: readonly string[]): IssueWarning[] {
  const out: IssueWarning[] = [];
  const workflows = files.filter((f) => WORKFLOW_FILE.test(f));
  if (workflows.length > 0 && workflows.length < files.length) {
    out.push({
      code: "mixed_workflow_files",
      section: "Files",
      message: `## Files: ${workflows.join(", ")} needs its own issue if the worker may not push workflow files`,
    });
  }
  for (const item of constraints) {
    if (!OWNER_DECISION.test(item) || ISO_DATE.test(item)) continue;
    out.push({
      code: "undated_decision",
      section: "Constraints",
      message: `## Constraints: '${item.split("\n")[0]}' has no date; add the day the owner decided, or mark it as Proposal`,
    });
  }
  return out;
}

export function validateIssue(description: string, opts: IssueOptions = {}): IssueResult {
  const errors: IssueError[] = [];
  const found = new Map<IssueSectionKey, string[]>();
  const byName = new Map(ISSUE_SECTIONS.map((s) => [s.heading.toLowerCase(), s]));

  for (const raw of splitSections(description)) {
    const def = byName.get(normalize(raw.heading));
    if (!def) {
      const name = raw.heading.trim();
      errors.push({ code: "unknown_section", section: name, message: `unknown section ## ${name}` });
    } else if (found.has(def.key)) {
      errors.push({ code: "duplicate_section", section: def.heading, message: `duplicate section ## ${def.heading}` });
    } else {
      found.set(def.key, raw.lines);
    }
  }
  for (const def of ISSUE_SECTIONS) {
    if (found.has(def.key)) continue;
    errors.push({ code: "missing_section", section: def.heading, message: `missing section ## ${def.heading}` });
  }

  const sections = Object.fromEntries(ISSUE_SECTIONS.map((s) => [s.key, ""])) as Record<IssueSectionKey, string>;
  const unclearFiles: string[] = [];
  const parsed: Omit<ParsedIssue, "sections"> = { designLinks: [], files: [], acceptance: [], tests: [], verify: [] };

  for (const def of ISSUE_SECTIONS) {
    const lines = found.get(def.key);
    if (!lines) continue;
    const fail = (code: IssueErrorCode, message: string) =>
      errors.push({ code, section: def.heading, message: `## ${def.heading}: ${message}` });
    const content = lines.join("\n").trim();
    if (content === "") {
      fail("empty_section", "empty");
      continue;
    }
    if (NONE.test(content)) {
      if (def.none || (def.key === "design" && opts.allowNoDesign)) continue;
      fail("none_not_allowed", "'none' is not allowed");
      continue;
    }
    sections[def.key] = content;

    if (def.key === "design") {
      parsed.designLinks = [...content.matchAll(LINK)].map((m) => m[1] ?? (m[2] ?? "").replace(/[.,;:]+$/, ""));
      if (parsed.designLinks.length === 0) fail("no_link", "no link to the design document");
    } else if (def.key === "files") {
      for (const line of lines) {
        if (line.trim() === "") continue;
        const item = LIST_ITEM.exec(line)?.[1];
        if (item === undefined) {
          fail("not_list_item", `'${line.trim()}' is not a list item`);
          continue;
        }
        if (!namesOnePath(item.trim())) unclearFiles.push(item.trim());
        const path = fileEntry(item.trim());
        const problem = pathProblem(path);
        if (problem) fail("bad_path", `'${path}' ${problem}`);
        else parsed.files.push(path);
      }
    } else if (def.key === "acceptance" || def.key === "tests") {
      const items = listItems(lines);
      if (items.length === 0) fail("no_items", "no list items");
      parsed[def.key] = items;
    } else if (def.key === "verify") {
      parsed.verify = commands(lines);
      if (parsed.verify.length === 0) fail("no_commands", NO_COMMANDS);
    }
  }

  const warnings = issueWarnings(parsed.files, listItemBlocks(found.get("constraints") ?? []));
  return errors.length > 0
    ? { ok: false, errors, files: parsed.files, unclearFiles, warnings }
    : { ok: true, issue: { sections, ...parsed }, unclearFiles, warnings };
}

async function main(argv: string[]): Promise<number> {
  const file = argv.find((a) => !a.startsWith("--"));
  if (!file) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const result = validateIssue(await readFile(file, "utf8"), { allowNoDesign: !argv.includes("--require-design") });
  for (const warning of result.warnings) process.stdout.write(`${file}: warning: ${warning.message}\n`);
  if (result.ok) {
    process.stdout.write(`${file}: valid issue\n`);
    return 0;
  }
  for (const error of result.errors) process.stdout.write(`${file}: ${error.message}\n`);
  return 1;
}

if (import.meta.main ?? process.argv[1]?.endsWith("validate_issue.ts")) {
  process.exit(await main(process.argv.slice(2)));
}
