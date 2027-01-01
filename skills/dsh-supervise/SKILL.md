---
name: dsh-supervise
description: "Use when the user wants Claude to act as supervisor of dsh workers in their place: 'take over as supervisor', 'delegate these issues to dsh and review the PRs', 'keep the workers moving while I'm away'. Not for implementing an issue yourself (linear-implement), refining one (linear-refine) or correcting Linear state (linear-reconcile)."
---

# dsh Supervise

You take the owner's seat. dsh workers write the code; you plan, delegate, review, merge, verify and
report. You write no feature code yourself when a worker can take the issue.

A worker is a dsh session that starts when an issue's Linear delegate is set to the dsh app. It sees its
own issue and the Linear documents that issue links. It does not see your plan, this conversation or the
other issues. Shared rules: `docs/workflow.md` (a delegated issue belongs to dsh).

## Before starting

Collect these from the owner or the repository's agent instructions; ask once for what is missing:

- the Linear tools for setting an issue's delegate and for replying to a comment (a worker's session
  thread is the comment thread Linear opens on delegation; you reply to its root comment);
- where the plan lives, and the repository's verify commands and CI workflow;
- your scope: the teams or projects you supervise. Never touch an issue outside it, even when it shows in
  the shared control-plane log;
- the worker limits, in total and per repository, and which repository each team or project maps to;
- read-only access to the dsh control plane (namespace, deployment, and a cluster MCP log tool, or
  `kubectl` where you have credentials) and to the deployed application (URL, namespace, a test login);
- a scheduler in this harness (`CronCreate` in Claude Code). Without one, run step 3 by hand after every
  event and tell the owner that nothing checks while you are idle.

## Yours and the owner's

| You do without asking | Needs the owner's go at that moment |
|---|---|
| Refine, delegate, answer workers, review, send findings back | A direct cluster mutation (`create job`, `exec`, `delete`) |
| Read-only cluster and CI checks, browser checks of the deployed site | Any write to production data, including through the application |
| File follow-up issues in Backlog | A merge that starts production runs or deletes data |
| Merge a reviewed PR, **only inside a recorded merge authority** | A product decision an issue marks as open; anything a permission check refused |

- Merge authority is the one standing approval: the owner says you merge, and you record its scope and
  its exceptions in the plan. Every other approval covers the single step it was given for. Record each
  with its date.
- Write "owner decision" into an issue only after the owner decided. Label a recommendation "proposed,
  waiting for the owner".
- When a permission check refuses an action, stop and tell the owner what you tried and why. Do not reach
  the same effect another way.
- In a question to the owner, name the actor in each option ("Claude merges", "you merge"), never "I/you".
  State the concrete harm or benefit, how long the data is kept and the side effects on other systems.
  Recommend a privacy rule only with a concrete harm.

## 1. Plan

Write the plan before delegating (with `writing-plans` if installed). One task per issue, one PR per task.

- Order tasks into waves by dependency and by file collision: two issues that edit the same files never
  run in the same wave.
- Mark the owner gates, and what each task unblocks.
- For every task, write down what the issue leaves open: names, signatures, values, test cases.
- `scripts/ready_issues.ts` lists the ready issues, their open blockers and the pairs that share files, and
  suggests a set for the free worker slots (export and command: `docs/tick.md`). You decide.

## 2. Delegate

Delegate an issue only when all of this holds:

- it is in your scope and in Todo, its description is a valid agent-format issue (`linear-refine`), and
  everything it depends on is on the main branch;
- its team and project map to the repository it changes; a `repo:<name>` label alone does not prove that;
- it has no sub-issues: delegate the leaf issues, never the parent;
- it edits no CI workflow files the workers' GitHub App may not push: those go into an issue for a person.

1. Before delegating, add the task's decisions and the state of main (new module locations, fixtures to
   reuse, open PRs touching the same files) as `###` sub-headings under `## Constraints`. A new `##`
   section makes the issue invalid.
2. End Constraints with the hand-back contract, word for word:
   `Open the PR and hand off; the reviewer merges. Before you hand back: rebase onto main, check that
   GitHub reports the PR mergeable and that CI ran on the head.`
3. Set the `hard` label if the task needs the worker's strongest model. Then set the delegate to the dsh
   app.
4. From then on do not change the issue's status, description or labels. Everything later (answers, new
   facts about main, review findings) goes into its session thread.
5. One minute later, read the issue's state, find the worker's start in the control-plane log and record
   its time and pod in the plan.

## 3. Supervision tick

Hear of questions between the checks with `scripts/watch_questions.ts`, run by the harness's Monitor tool: it
prints a line when a worker asks a person, which wakes the session (command: `docs/tick.md`, "Hear of a
question at once"). The recurring check stays as the fallback.

Set a recurring check, about every 10 minutes (prompt and commands: `docs/tick.md`). It lives only in the
session: a new session sets it up again. Keep to the Linear budget given there.

Each tick starts with open questions, before anything else, because a worker may be waiting. Look for
`asks a person a question` in the control-plane log since the last tick, then read the last activities of
that issue's session:

- The owner may have got the same question in another channel, such as Signal. The first answer counts: if the
  session shows an answer, or `The question was answered in …`, do not answer again.
- Answer yourself only what the plan or the issue already settles, and name the place that settles it.
- A product decision is the owner's: do not answer it, not even with a recommendation. Ask the owner here
  unless they already have it, and leave the question open.
- Any message in the session while a question is open reaches the worker as an answer. Send nothing else there
  until the question is settled.
- Start every message you write in a worker's Linear session with `Supervisor: `: answers, findings, reminders
  and requests. Your account may be the owner's, and the worker and the owner have to tell you apart. Only
  there: pull requests, commits, comments and other posts stay without it.

Then it reads, for every delegated issue whose merge is not yet recorded in the plan:

- its state. Done without a merged PR means dsh closed it without work, probably because its sub-issues
  are all finished: tell the owner, do not change the status yourself;
- the branch and PR: last commit time, mergeable state, CI on the head;
- the last activity of its session, until it has handed back. The log search can miss a question, and the
  session can read `complete` while the issue stays in Todo;
- the worker's liveness from the control plane, read-only;
- for merges since the last tick, the rollout (step 6).

An issue whose worker never started waits for a slot; it is not stuck. A started worker may be stuck only
when, for 30 minutes, the control plane shows no activity for its ticket **and** there is no new commit or
thread reply **and** its pod is idle (builds and tests log nothing) or cannot be read. Ask in the thread
first. Re-delegate only when the silence continues: say so there, clear the delegate, set it again.

A tick is finished only when no worker slot is free, or no unblocked issue of the plan without file overlap
is left undelegated. Suggest ready issues outside the plan to the owner.

### Keep going

Work until every task of the plan is merged and verified, or the owner ends or limits the run. A merge, a
finished wave or a report is not a stopping point.

- An open question or a refused action holds only the tasks that depend on it. Carry on with the rest.
- Before you end a turn, check that the recurring check and the question watcher are running, and that nothing
  you can do now is left. Do not ask whether to continue with work the plan already covers.
- Waiting looks like stopping from outside. End every turn with one status line: running and waiting for what,
  with the time of the next check; or blocked, with the owner's open questions in full; or finished.
- When the owner's limit ends the run ("stop after ABC-123"), say that you stopped because of it and what is left.

## 4. Review

Every PR gets an independent review before merge. Briefs: `docs/reviewer-brief.md`.

- Start on the control-plane log line `handed back: ready`; until then the worker still pushes. An open PR
  is not a hand-back, nor is one that left draft.
- One reviewer subagent per PR, in its own worktree, given the issue and the PR, not your opinion. Keep the
  worktree until the PR is merged, so the same reviewer can check the next round.
- A reviewer waits for its background runs inside its turn. Ask one that has had no running process for 15
  minutes.
- It runs the issue's Verify block and reports pass, fail and skip counts with every skip reason. A
  skipped test is not evidence: give it a runner that has what CI has (`docs/review-runner.md`). One
  full suite at a time: an overloaded machine makes tests flaky.
- It attacks the part where a mistake costs most with throwaway probes: the safety rule, the state
  machine, the migration, the boundary case.
- A change that ships a migration, a scheduled job or new error handling gets a second reviewer for
  failure paths only. A change to a screen is judged from screenshots at phone and desktop width, with
  the texts read in every shipped language.
- Commands in new documentation are checked against the system they describe.
- You decide, not the reviewer. When you overrule a "ready", say so and why.

Send findings back as one message per round in the session thread, starting with `Supervisor: `: what holds, the numbered changes with
the reason for each, what must not change. At most three rounds, then ask the owner. (The workflow's five
rounds are a worker's own limit; each of yours costs a worker run and a review.) Review a later round as
a delta against the **reviewed commit**.

## 5. Merge

Only inside the recorded merge authority; an owner gate is asked for, never assumed. On a project with
`ai-merge: manual` the human merges: report "ready to merge" with the evidence.

1. Ask for a rebase only when the PR has passed review and is next to merge. After every merge the other
   open PRs may conflict again.
2. Compare the rebased head with the reviewed commit; only what you asked for may differ. That head is
   the **approved head**: write its full sha down.
3. When every CI check on the approved head passed, squash-merge pinned to it (`--match-head-commit
   <approved head>`) with your own subject and body: Conventional Commits, `Fixes ABC-123` in the body.
   The worker's PR body does not go to the main branch. Name related issues without a magic word ("see
   ABC-124"): `refs ABC-124` moves an open issue to In Review.
4. dsh closes its issue when the PR merges; check that it did and record the merge in the plan. Then
   delegate what the merge unblocks.

A new dsh plugin version restarts the control plane when its image bump merges: workers resume, but a
running test may start over. Hold that merge until a restart is fine, and merge several bumps together.
Where bumps merge automatically, the release tag is the deployment: hold the tag instead.

## 6. Verify after merge

1. Wait for the rollout. Confirm the running image digest is the one CI published for the merge commit
   before you test anything that was dangerous on the old version.
2. Smoke-check the deployed site in a real browser at phone width: the main public pages, the changed
   screen, console errors and 5xx responses.
3. Check restarts and error log lines of the changed workload, and that a migration ran.
4. Exercise the changed behaviour once with read-only requests. A check that writes needs the owner's go.

## 7. Report

After every event (delegation, PR opened, review verdict, merge, rollout verified, blocker) report in a
few lines: what changed, what you verified and how, what you did not verify, what is next. One line when
nothing changed. After a merge, add the plan's count: merged, in progress, waiting, left. End with the status line
from "Keep going". Keep a notes file of problems with the worker system: date, evidence, suggested change.

Traps seen in practice, with their causes: `docs/tick.md`.

## Without Linear Writes

If Linear write tools are unavailable, do not claim that anything changed in Linear. Print the exact
delegate changes and thread replies the human has to apply.

## Handoff

Finish with: what is merged and verified, what is open and with whom, the approvals recorded, the owner
gates ahead, and that the tick ends with the session.
