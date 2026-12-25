import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ExportedIssue, formatReport, pathsOverlap, readyIssues } from "../scripts/ready_issues";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(import.meta.dir, "fixtures", "ready-issues");

const describeIssue = (files: string[]) =>
  [
    ["Goal", "Change it."],
    ["Why", "It is wrong."],
    ["Design excerpt", "none"],
    ["Interfaces in", "none"],
    ["Interfaces out", "none"],
    ["Files", files.map((f) => `- \`${f}\``).join("\n")],
    ["Constraints", "none"],
    ["Out of scope", "none"],
    ["Acceptance criteria", "- it works"],
    ["Tests expected", "- one test"],
    ["Verify", "- `bun test`"],
  ]
    .map(([heading, text]) => `## ${heading}\n${text}`)
    .join("\n\n");

const issue = (identifier: string, files: string[], over: Partial<ExportedIssue> = {}): ExportedIssue => ({
  identifier,
  title: `Title of ${identifier}`,
  status: "Todo",
  statusType: "unstarted",
  priority: "Medium",
  delegate: null,
  subIssues: [],
  relations: [],
  description: describeIssue(files),
  ...over,
});

const blockedBy = (identifier: string, statusType?: string, status?: string) => ({
  relationType: "blockedBy",
  issue: { identifier, status, statusType },
});

const readyIds = (issues: ExportedIssue[]) => readyIssues(issues, [], 9).ready.map((r) => r.id);

describe("pathsOverlap", () => {
  const cases: [string, string, boolean][] = [
    ["src/a.ts", "src/a.ts", true],
    ["./src/a.ts", "src/a.ts", true],
    ["src/a.ts", "src/b.ts", false],
    ["src/a.ts", "src/a.tsx", false],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/deep/a.ts", false],
    ["src/**", "src/deep/a.ts", true],
    ["src/**/a.ts", "src/a.ts", true],
    ["**/*.test.ts", "src/**", true],
    ["src/**/*.go", "src/**/*.ts", false],
    ["src/*", "src/deep/a.ts", true],
    ["src/comp*", "src/components/a.ts", true],
    ["src/comp*", "src/other/a.ts", false],
    ["src/a.ts", "src/**/*.go", false],
    ["etc/conf.d", "etc/conf.d/a.conf", true],
    ["etc/conf.d/", "etc/conf.d/*.conf", true],
    [".github", ".github/*.yml", true],
    ["src/a*.ts", "src/*b.ts", true],
    ["src/a*.ts", "src/b*.ts", false],
    ["src/?.ts", "src/ab.ts", false],
    ["src/{a,b}.ts", "src/b.ts", true],
    ["src/{a,b}.ts", "src/c.ts", false],
    ["src", "src/deep/a.ts", true],
    ["src/", "src/deep/a.ts", true],
    ["src", "srcs/a.ts", false],
    [".", "src/a.ts", true],
    ["src/routes/[id]/page.ts", "src/routes/[id]/page.ts", true],
    ["src/routes/[id]/page.ts", "src/routes/[slug]/page.ts", false],
    ["src/\\*\\*", "src/a.ts", true],
  ];
  for (const [a, b, expected] of cases) {
    test(`${a} and ${b}: ${expected}`, () => {
      expect(pathsOverlap(a, b)).toBe(expected);
      expect(pathsOverlap(b, a)).toBe(expected);
    });
  }
});

describe("readyIssues", () => {
  test("a blocker counts until it is closed", () => {
    const report = readyIssues(
      [
        issue("ABC-1", ["a"], { relations: [blockedBy("ABC-90", "completed", "Done"), blockedBy("ABC-91", "canceled")] }),
        issue("ABC-2", ["b"], { relations: [blockedBy("ABC-92", "started", "In Review")] }),
        issue("ABC-3", ["c"], { relations: [blockedBy("ABC-93")] }),
        issue("ABC-4", ["d"], { relations: [{ relationType: "blocks", issue: { identifier: "ABC-2" } }] }),
      ],
      [],
      9,
    );
    expect(report.ready.map((r) => r.id)).toEqual(["ABC-1", "ABC-4"]);
    expect(report.notReady).toEqual([
      { id: "ABC-2", reasons: ["blocked by ABC-92 (In Review)"] },
      { id: "ABC-3", reasons: ["blocked by ABC-93 (state not in the export)"] },
    ]);
  });

  test("the exported blocker wins over the state stored in the relation", () => {
    const blocked = issue("ABC-1", ["a"], { relations: [blockedBy("ABC-2", "started", "In Progress")] });
    expect(readyIds([blocked, { identifier: "ABC-2", statusType: "completed" }])).toEqual(["ABC-1"]);
  });

  test("only a valid issue in Todo is ready, and closed issues are left out", () => {
    const report = readyIssues(
      [
        issue("ABC-1", ["a"], { status: "Backlog", statusType: "backlog" }),
        issue("ABC-2", ["b"], { description: null }),
        issue("ABC-3", ["c"], { status: "Done", statusType: "completed" }),
      ],
      [],
      9,
    );
    expect(report.ready).toEqual([]);
    expect(report.notReady.map((n) => n.id)).toEqual(["ABC-1", "ABC-2"]);
    expect(report.notReady[0].reasons).toEqual(["status Backlog"]);
    expect(report.notReady[1].reasons).toContain("invalid: missing section ## Files");
  });

  test("an issue that shares files with started or delegated work is ready but not suggested", () => {
    const report = readyIssues(
      [
        issue("ABC-1", ["src/a.ts"]),
        issue("ABC-2", ["docs/x.md"]),
        issue("ABC-3", ["lib/z.ts"]),
        issue("ABC-4", ["src/**"], { status: "In Progress", statusType: "started" }),
        issue("ABC-5", ["docs/*.md"], { delegate: { name: "worker" } }),
      ],
      [],
      9,
    );
    expect(report.ready.map((r) => r.id)).toEqual(["ABC-1", "ABC-2", "ABC-3"]);
    expect(report.overlaps).toEqual([
      { a: "ABC-1", b: "ABC-4", files: [["src/a.ts", "src/**"]] },
      { a: "ABC-2", b: "ABC-5", files: [["docs/x.md", "docs/*.md"]] },
    ]);
    expect(report.suggested).toEqual(["ABC-3"]);
  });

  test("running work keeps its files when another section is invalid, and is flagged when Files is", () => {
    const running = { status: "In Progress", statusType: "started" };
    const report = readyIssues(
      [
        issue("ABC-1", ["src/a.ts"]),
        issue("ABC-2", [], { ...running, description: `${describeIssue(["src/a.ts"])}\n\n## Notes\nlate` }),
        issue("ABC-3", [], { ...running, description: "plain text" }),
      ],
      [],
      9,
    );
    expect(report.running).toEqual([
      { id: "ABC-2", unclearFiles: [] },
      { id: "ABC-3", unclearFiles: ["missing section ## Files"] },
    ]);
    expect(report.suggested).toEqual([]);
  });

  test("the suggestion fills as many slots as it can, in input order", () => {
    const issues = [issue("ABC-1", ["src/**"]), issue("ABC-2", ["src/a.ts"]), issue("ABC-3", ["src/b.ts"]), issue("ABC-4", ["c.ts"])];
    expect(readyIssues(issues, [], 0).suggested).toEqual([]);
    expect(readyIssues(issues, [], 2).suggested).toEqual(["ABC-1", "ABC-4"]);
    expect(readyIssues(issues, [], 3).suggested).toEqual(["ABC-2", "ABC-3", "ABC-4"]);
    expect(readyIssues(issues, [], 9).suggested).toEqual(["ABC-2", "ABC-3", "ABC-4"]);
  });

  test("an issue missing from the current list is unknown, not ready", () => {
    const report = readyIssues([issue("ABC-1", ["a"])], [issue("ABC-1", ["a"]), issue("ABC-2", ["b"])], 9);
    expect(report.ready.map((r) => r.id)).toEqual(["ABC-1"]);
    expect(report.notReady).toEqual([{ id: "ABC-2", reasons: ["state unknown: not in the current list (closed or moved?)"] }]);
  });

  test("the state comes from the current list only, the description may be older", () => {
    const { description: _x, ...state } = issue("ABC-1", ["a"], { status: "In Progress", statusType: "started" });
    const report = readyIssues([state], [issue("ABC-1", ["a"])], 9);
    expect(report.ready).toEqual([]);
    expect(report.running).toEqual([{ id: "ABC-1", unclearFiles: [] }]);
  });

  test("a parent is never ready", () => {
    const child = (statusType: string) => ({ identifier: "ABC-9", statusType });
    const windowed = (hasMore: boolean) => ({ page: { hasMore }, items: [child("completed")] });
    const report = readyIssues(
      [
        issue("ABC-1", ["a"], { subIssues: [child("started"), child("completed")] }),
        issue("ABC-2", ["b"], { subIssues: windowed(false) }),
        issue("ABC-3", ["c"], { subIssues: windowed(true) }),
        issue("ABC-4", ["d"], { subIssues: { page: { hasMore: false }, items: [] } }),
      ],
      [],
      9,
    );
    expect(report.ready.map((r) => r.id)).toEqual(["ABC-4"]);
    expect(report.notReady).toEqual([
      { id: "ABC-1", reasons: ["has open sub-issues (ABC-9)"] },
      { id: "ABC-2", reasons: ["all its sub-issues are closed, so dsh would close it without work"] },
      { id: "ABC-3", reasons: ["has sub-issues"] },
    ]);
  });

  test("an archived or trashed issue is never ready", () => {
    const report = readyIssues(
      [issue("ABC-1", ["a"], { archivedAt: "2030-01-01T00:00:00Z" }), issue("ABC-2", ["b"], { trashed: true })],
      [],
      9,
    );
    expect(report.ready).toEqual([]);
    expect(report.notReady).toEqual([
      { id: "ABC-1", reasons: ["archived"] },
      { id: "ABC-2", reasons: ["in the trash"] },
    ]);
  });

  test("an unreadable file entry keeps an issue out of the suggestion and flags running work", () => {
    const unclear = describeIssue(["src/a.ts"]).replace("- `src/a.ts`", "- `src/a.ts`, `src/b.ts`");
    const report = readyIssues(
      [
        issue("ABC-1", [], { description: unclear }),
        issue("ABC-2", ["c"]),
        issue("ABC-3", [], { description: unclear.replaceAll("src", "lib"), statusType: "started" }),
      ],
      [],
      9,
    );
    expect(report.ready.map((r) => r.unclearFiles)).toEqual([["`src/a.ts`, `src/b.ts`"], []]);
    expect(report.running).toEqual([{ id: "ABC-3", unclearFiles: ["`lib/a.ts`, `lib/b.ts`"] }]);
    expect(report.suggested).toEqual(["ABC-2"]);
    const text = formatReport(report, 9);
    expect(text).toContain("ABC-1 [Medium] Title of ABC-1; files unknown, not suggested: `src/a.ts`, `src/b.ts`");
    expect(text).toContain("ABC-3: warning: files unknown, check its overlaps by hand: `lib/a.ts`, `lib/b.ts`");
  });

  test("names a left-out issue of higher priority and the blockers counted as closed", () => {
    const report = readyIssues(
      [
        issue("ABC-1", ["src/**"], { priority: "Urgent" }),
        issue("ABC-2", ["src/a.ts"], { priority: "No priority" }),
        issue("ABC-3", ["src/b.ts"], { priority: "Urgent", relations: [blockedBy("ABC-8", "duplicate", "Duplicate")] }),
      ],
      [],
      2,
    );
    expect(report.suggested).toEqual(["ABC-2", "ABC-3"]);
    expect(report.leftOut).toEqual([{ id: "ABC-1", above: ["ABC-2"] }]);
    const text = formatReport(report, 2);
    expect(text).toContain("ABC-3 [Urgent] Title of ABC-3; blockers counted as closed: ABC-8 (Duplicate)");
    expect(text).toContain("Left out although of higher priority than ABC-2: ABC-1");
  });

  test("an incomplete export is an error, not a ready issue", () => {
    const { relations: _r, ...noRelations } = issue("ABC-1", ["a"]);
    const { delegate: _d, ...noDelegate } = issue("ABC-1", ["a"]);
    const { description: _x, ...noDescription } = issue("ABC-1", ["a"]);
    expect(() => readyIssues([noRelations], [], 1)).toThrow("ABC-1: the export has no relations");
    expect(() => readyIssues([noDelegate], [], 1)).toThrow("ABC-1: the export has no delegate");
    expect(() => readyIssues([noDescription], [], 1)).toThrow("no description exported for ABC-1");
    const { subIssues: _s, ...noSubIssues } = issue("ABC-1", ["a"]);
    const { priority: _p, ...noPriority } = issue("ABC-1", ["a"]);
    expect(() => readyIssues([noSubIssues], [], 1)).toThrow("ABC-1: the export has no subIssues");
    expect(() => readyIssues([noPriority], [], 1)).toThrow("ABC-1: the export has no priority");
    const oddPriority = issue("ABC-1", ["a"], { priority: "Someday" });
    expect(() => readyIssues([oddPriority], [], 1)).toThrow("ABC-1: unknown priority 'Someday'");
    const untyped = { relations: [{ issue: { identifier: "ABC-2" } }] };
    expect(() => readyIssues([issue("ABC-1", ["a"], untyped)], [], 1)).toThrow("ABC-1: a relation has no relationType");
    const windowed = { page: { hasMore: true }, items: [] };
    expect(() => readyIssues([issue("ABC-1", ["a"], { relations: windowed })], [], 1)).toThrow("only a part of the relations");
  });
});

describe("the bundled script", () => {
  const run = (...args: string[]) =>
    spawnSync("bun", [path.join(ROOT, "skills/dsh-supervise/scripts/ready_issues.ts"), ...args], { encoding: "utf8" });

  test("joins the current list with descriptions exported earlier", () => {
    const result = run("--slots", "2", "--states", path.join(FIXTURES, "states.json"), path.join(FIXTURES, "issues.json"));
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`Ready:
  ABC-11 [High] Retry failed uploads
  ABC-12 [Low] Show upload progress
Not ready:
  ABC-13: blocked by ABC-12 (Todo)
  ABC-15: state unknown: not in the current list (closed or moved?)
In progress or delegated:
  ABC-14
Overlapping files:
  ABC-12 and ABC-14: web/src/upload.ts with web/src/**
Suggestion for 2 free slots:
  ABC-11
`);
    expect(result.status).toBe(0);
  });

  test("rejects bad usage", () => {
    const states = path.join(FIXTURES, "states.json");
    expect(run("--slots", "1", states).status).toBe(2);
    expect(run("--states", states).status).toBe(2);
    expect(run("--slots", "x", "--states", states).status).toBe(2);
    expect(run("--slots", "1", "--states", states, "--nope").status).toBe(2);
  });

  test("rejects a list it cannot trust and names the file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ready-issues-"));
    const save = (name: string, content: string) => {
      writeFileSync(path.join(dir, name), content);
      return path.join(dir, name);
    };
    const page = (offset: number, hasMore: boolean) => JSON.stringify({ page: { offset, count: 1, hasMore }, issues: [] });
    try {
      const fails = (message: string, ...states: string[]) => {
        const result = run("--slots", "1", ...states.flatMap((s) => ["--states", s]));
        expect(result.stderr).toContain(message);
        expect(result.status).toBe(1);
      };
      const first = save("first.json", page(0, true));
      const last = save("last.json", page(1, false));
      fails("first.json: the list goes on after this page", first);
      fails("last.json: the list starts before this page", last);
      fails("/broken.json: not valid JSON", save("broken.json", "{"));
      fails("shape.json: expected a list of issues", save("shape.json", "{}"));
      expect(run("--slots", "1", "--states", first, "--states", last).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
