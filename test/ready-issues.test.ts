import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { type ExportedIssue, pathsOverlap, readyIssues } from "../scripts/ready_issues";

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
  delegate: null,
  relations: [],
  description: describeIssue(files),
  ...over,
});

const blockedBy = (identifier: string, statusType?: string, status?: string) => ({
  relationType: "blockedBy",
  issue: { identifier, status, statusType },
});

const readyIds = (issues: ExportedIssue[]) => readyIssues(issues, 9).ready.map((r) => r.id);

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
      9,
    );
    expect(report.running).toEqual([
      { id: "ABC-2", filesUnknown: false },
      { id: "ABC-3", filesUnknown: true },
    ]);
    expect(report.suggested).toEqual([]);
  });

  test("the suggestion fills as many slots as it can, in input order", () => {
    const issues = [issue("ABC-1", ["src/**"]), issue("ABC-2", ["src/a.ts"]), issue("ABC-3", ["src/b.ts"]), issue("ABC-4", ["c.ts"])];
    expect(readyIssues(issues, 0).suggested).toEqual([]);
    expect(readyIssues(issues, 2).suggested).toEqual(["ABC-1", "ABC-4"]);
    expect(readyIssues(issues, 3).suggested).toEqual(["ABC-2", "ABC-3", "ABC-4"]);
    expect(readyIssues(issues, 9).suggested).toEqual(["ABC-2", "ABC-3", "ABC-4"]);
  });

  test("an incomplete export is an error, not a ready issue", () => {
    const { relations: _r, ...noRelations } = issue("ABC-1", ["a"]);
    const { delegate: _d, ...noDelegate } = issue("ABC-1", ["a"]);
    const { description: _x, ...noDescription } = issue("ABC-1", ["a"]);
    expect(() => readyIssues([noRelations], 1)).toThrow("ABC-1: the export has no relations");
    expect(() => readyIssues([noDelegate], 1)).toThrow("ABC-1: the export has no delegate");
    expect(() => readyIssues([noDescription], 1)).toThrow("ABC-1: the export has no description");
    const windowed = { page: { hasMore: true }, items: [] };
    expect(() => readyIssues([issue("ABC-1", ["a"], { relations: windowed })], 1)).toThrow("only a part of the relations");
  });
});

describe("the bundled script", () => {
  const run = (...args: string[]) =>
    spawnSync("bun", [path.join(ROOT, "skills/dsh-supervise/scripts/ready_issues.ts"), ...args], { encoding: "utf8" });

  test("reads the Linear tools' exports, a later file updating an earlier one", () => {
    const result = run("--slots", "2", path.join(FIXTURES, "issues.json"), path.join(FIXTURES, "states.json"));
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`Ready:
  ABC-11 Retry failed uploads
  ABC-12 Show upload progress
Not ready:
  ABC-13: blocked by ABC-12 (Todo)
In progress or delegated:
  ABC-14
Overlapping files:
  ABC-12 and ABC-14: web/src/upload.ts with web/src/**
Suggestion for 2 free slots:
  ABC-11
`);
    expect(result.status).toBe(0);
  });

  test("rejects bad usage and an unknown shape", () => {
    expect(run(path.join(FIXTURES, "issues.json")).status).toBe(2);
    expect(run("--slots", "x", path.join(FIXTURES, "issues.json")).status).toBe(2);
    const wrong = run("--slots", "1", path.join(ROOT, "package.json"));
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("expected a list of issues");
  });
});
