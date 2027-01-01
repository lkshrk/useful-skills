# Supervision tick

Create it once per session with the harness's scheduler (`CronCreate` in Claude Code), recurring, about
every 10 minutes on an off minute (`4-59/10 * * * *`). The job dies with the session; the plan says so,
and a new session creates it again. Without a scheduler, run the same steps by hand after every event.

Fill the placeholders and use this as the prompt:

```text
Supervision tick for <goal> (plan: <path to the plan>). Do not stop the work; check and act. Scope: <teams
or projects>; never touch an issue outside it, even when it shows in the shared log. Worker limits:
<total> in total, <n> per repository. Start every message you write in a worker's session with
"Supervisor: "; no other post gets it. The Linear credential may be shared and is rate-limited per hour:
per tick one list call for the states, then one small read per issue that is not handed back.
0. Open questions first: search the control-plane log since the last tick for "asks a person a question" and
   read the last activities of those issues' sessions. Already answered there, or "The question was
   answered in ...": leave it. Settled by the plan or the issue: answer in the session thread and name the
   place that settles it. Anything else is an owner decision: do not answer it or recommend in the thread;
   ask the owner in this session unless they already have the question. Start the question watcher again if
   it is not running.
1. Workers: list the state of every issue the plan has delegated and not yet recorded as merged, Done ones
   included. Done without a merged pull request: dsh closed it without work, probably because all its
   sub-issues are finished; tell the owner and leave the status alone. For the others read the branch, the
   pull request and, until the hand-back (session complete, PR open, last activity not a question;
   findings you sent reopen it), the last activity of the session. A question found here: as in 0. A
   blocker: answer it in the session thread from the plan and the issue, or ask the owner.
2. Liveness: read the dsh control-plane log (read-only) for the last 30 minutes with <the cluster MCP log
   tool, or `kubectl -n <dsh namespace> logs deploy/<control plane> --since=30m --timestamps`>. Each
   worker start is a "built the tools" line with the ticket hash (the 12-character suffix of the worker's
   branch name; no branch yet: the line whose time fits both the delegation and the session's first
   reply). Record hash, start time and pod in the plan; the pod is the one that started or cloned the
   repository at that time. No record: reread the log back to the delegation. No start there: the issue
   waits for a slot, it is not stuck (tell the owner if a slot is free). Several lines fit: report the
   start as unconfirmed. A started worker may be stuck when for 30 minutes there is no log line for its ticket, no commit, no thread reply AND
   its pod uses almost no CPU, or you cannot tell: ask in the thread. Re-delegate only when silence
   continues after that (say so in the thread, clear the delegate, set it again).
3. Pull requests from delegated issues: review any that was handed back (log line "handed back: ready")
   and is not yet reviewed, with one full test suite at a time; an open PR without a hand-back is not
   ready for review. Ask a reviewer that has had no running process for 15 minutes. Send findings
   back through the thread. Merge a PR only if the plan records the owner's merge authority, the task is
   not marked as an owner gate, review passed, and CI is green on the approved head; otherwise report it
   as ready and ask. In the merge text, name related issues without a magic word ("see ABC-124"). Keep the
   reviewer's worktree until the merge.
4. Merged since the last tick: verify the rollout and the deployed site with read-only checks, then record
   the merge in the plan.
5. <any long-running job being watched>: if it ended, record its numbers where the plan says.
6. Delegate every unblocked Todo issue of the plan that shares no files with running work, while a worker
   slot is free and no owner gate holds it; suggest other ready issues to the owner.
   `scripts/ready_issues.ts` ("Choose the next issues" in docs/tick.md) lists candidates; you decide.
   Follow step 2 of the dsh-supervise skill: valid agent format, decisions and state of main under
   Constraints, its hand-back text at the end, no change to the issue after delegation. Check that team
   and project map to the repository it changes, that it has no sub-issues (delegate the leaf issues, never
   the parent) and that it edits no CI workflow files the workers may not push. One minute after: read its
   state and look for the worker's start. The tick is finished only when no such issue is left or no slot
   is free.
7. Add any problem with the worker system to <notes file>.
8. Report to the owner in a few lines only what changed since the last tick; if nothing changed, one line.
   After a merge, add the plan's count: merged, in progress, waiting, left. End with one status line: running
   and waiting for what, with the time of the next check; or blocked, with the open questions in full; or
   finished. An open question holds only the tasks that depend on it.
Never mutate the cluster or write production data in a tick without the owner's go for that step.
```

## Hear of a question at once

`scripts/watch_questions.ts` reads the control-plane log every 30 seconds through the MCP gateway, with the one
read-only tool `flux-get_kubernetes_logs`, and prints a line for each new `asks a person a question`. Start it
with Claude Code's Monitor tool, `timeout_ms` 1800000 (the longest it keeps), and this command:

```sh
MCP_GATEWAY_URL=<gateway MCP address> node <skill directory>/scripts/watch_questions.ts \
  --ticket <prefix, such as ABC-> --state <scratch directory>/questions.json
```

- It runs with Node 24 or Bun, without further packages.
- The address is the `url` of the gateway's MCP server in the client's configuration. The key is read from the
  environment variable `LITELLM_API`; `--key-env` and `--url-env` name other variables. Never write the key into
  the command. `--key-header`, `--namespace` and `--deployment` change the other defaults.
- Repeat `--ticket` for several prefixes; without it you hear of every project in the shared log. A ticket that
  did not start on Linear or GitHub has no name and is left out when you filter.
- Monitor ends after 30 minutes: start it again with the same command at once. The `--state` file makes the new
  run go on where the last one stopped, without repeats. Use one file per watcher.
- On a line, handle that question as in step 0 of the tick. The line does not carry the question; read the
  session.
- `no log for 3 rounds` means that you hear of no question until `the log can be read again`. Tell the owner
  when the gateway refused the key. `question watcher stopped` names what to correct before the next start.
- The recurring check stays: a question asked just before the control plane restarts can be missing from the log.

## One command per tick

Collect the GitHub state in one shell call so a quiet tick stays cheap:

```sh
gh pr list --state open --json number,title,isDraft,statusCheckRollup,commits,mergeable,mergeStateStatus \
  --jq '.[] | "#\(.number) draft=\(.isDraft) \(.mergeable)/\(.mergeStateStatus) last=\(.commits[-1].oid[0:8]) \(.commits[-1].committedDate) checks=\([.statusCheckRollup[]?.conclusion] | group_by(.) | map("\(.[0]):\(length)") | join(","))  \(.title[0:60])"'
gh run list --branch main --limit 3 --json name,status,conclusion,headSha \
  --jq '.[] | "\(.headSha[0:8]) \(.name) \(.status) \(.conclusion)"'
```

Read the cluster read-only: with a cluster MCP server's log, resource and metrics tools, passing the same
deployment, time window and filter, or with `kubectl` where you have credentials:

```sh
kubectl -n <dsh namespace> logs deploy/<control plane> --since=30m --timestamps | grep -E '<ticket hash>|built the tools|ready:|asks a person a question|handed back:'
kubectl -n <app namespace> get pods --no-headers
kubectl -n <worker namespace> top pods
```

Prometheus answers the CPU question too:
`sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="<worker namespace>",container!=""}[10m]))`
(without `container!=""` it counts about double).

An empty `checks=` or a blank conclusion means CI is still running or never ran on that head. The PR list
does not show a hand-back or a question: the session does, and the log names the issue.

## Choose the next issues

`scripts/ready_issues.ts` needs no credential, only two kinds of JSON files saved from the Linear tools,
outside the repository:

- **states**, fresh each time: the list call (`ListIssues` on the team or project, Todo and in progress,
  all pages) with `select`: `identifier`, `title`, `status`, `statusType`, `priority`, `delegate`,
  `archivedAt`, `subIssues` and `relations`; within `subIssues` and the relation's `issue` select
  `identifier`, `status`, `statusType`, and take `relationType` too.
- **descriptions**, once per new or edited issue: `RetrieveEntities` with `identifier` and `description`.

```sh
bun <skill directory>/scripts/ready_issues.ts --slots <free slots for this repository> \
  --states states.json descriptions.json
```

- Save the tool's answer unchanged. If the harness shows a large answer only as a pointer or an excerpt,
  fetch the whole stored answer the way it describes, or list fewer issues per page (`limit`, `skip`) and
  pass `--states` once per page. Never fill a gap from memory.
- **One repository per run**; the script cannot tell them apart. Filter the list by its project or
  repository label, and delete entries that belong elsewhere from the states file.
- Ready: in Todo, not delegated, no sub-issues, valid (`--require-design` where the workspace needs a design
  link), no open blocker. Check yourself that a Done blocker is on the main branch.
- The suggestion is the largest set without shared files; ties follow the list's order, not the priority.
  It does not know the plan, owner gates, workflow files or files an issue forgot to list.

## What a session's state means

The last activity decides, not the status alone:

| Session | Meaning |
|---|---|
| Last activity is a question, any status, even `complete` | The worker waits, even if it wrote that it continues with a default. Answer now if the plan or the issue settles it, else it is the owner's. |
| `The question was answered in …` follows the question | Someone answered in another channel. Do not answer again. |
| `complete`, with a PR and a hand-back reply or the issue In Review | Handed back: review it. |
| `active`, but the log shows no worker start since you delegated | It waits for a slot, which other projects may be using. Not stuck; if a slot is free, tell the owner. |
| Any, the issue is Done without a merged PR | dsh closed it without work, usually as a parent of finished sub-issues. Tell the owner; do not change the status yourself. |
| `stale` | Neither a stall nor a hand-back. Check the PR, the log and the pod. |

## Is the worker alive

A working session is invisible from Linear and GitHub until it hands back. The control plane says more:

- It logs one line per session turn that names the ticket: `built the tools of <session> for Linear
  ticket <hash>`. The hash is the 12-character suffix of the worker's branch name
  (`agent/<slug>-<hash>`) and cannot be derived from the issue. Before the branch exists, look for the line
  whose time fits both the delegation and the session's first reply: the first line after the delegation
  may belong to another team or issue. If several fit, call the start unconfirmed.
- The Linear source logs `ready: N sessions, N prompts`. A count of 1 prompt shortly after your thread
  reply means dsh received it.
- Pods come from a pool and do not carry the ticket. Match them by time: the pod whose start, or whose
  repository clone in its own log, falls together with the ticket's `built the tools` line. Record hash,
  time and pod in the plan at every start, because the line soon leaves the 30-minute window; without a
  record, reread the log back to the delegation.
- A long build or test run logs nothing, often for more than 30 minutes. A busy pod is at work. An idle
  one proves nothing, since the worker may be waiting for its model: it is a reason to ask in the thread.
  When two pods fit, one busy pod is enough to wait.

## Linear budget

Linear allows 2500 requests per hour per credential, and other agents may share yours. Per tick, make one
list call for the states of the delegated issues (and sessions, if your tools list them) and one small read
of the last activity per issue that is not handed back. The check one minute after delegating is one read
more. Once an issue is handed back, the list, the PR and the log are enough until you send findings. Never
re-read a full issue description that has not changed; the saved descriptions keep it. When a write is
refused with a rate-limit error it was not posted: wait and retry it.

## Waiting for one PR

To merge as soon as CI is green without spending ticks on it, run a background command that waits and
merges only under stated conditions. `<approved head>` is the full sha you wrote down after comparing the
rebased head with the reviewed commit; never read it from the PR inside this command.

```sh
timeout 1500 gh pr checks <n> --watch --interval 30 >/dev/null 2>&1
ok=$(gh pr checks <n> --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' 2>/dev/null)
if [ "$ok" = true ]; then
  gh pr merge <n> --squash --match-head-commit <approved head> --subject "<subject> (#<n>)" --body "<body>"
else
  echo "NOT MERGED: checks are not all passed (failed, cancelled, pending or none reported)"
fi
```

- With no checks reported, `gh pr checks` prints a message instead of JSON, `ok` is not `true`, and
  nothing merges. A cancelled or failed check has another bucket and blocks as well.
- `--match-head-commit` refuses the merge when the branch moved after your comparison, so a push after
  the review cannot be merged unseen.
- Use it only for a PR inside the recorded merge authority.

## Traps

| Symptom | Cause |
|---|---|
| Checks of the deployed site fail with a login redirect after they worked | A stored test session outlived its rights. Log in fresh before each check. |
| A worker says "ready" and the PR is conflicting with no CI run | It skipped a rebase asked for in passing. Ask for the rebase as its own message. |
| Every open PR conflicts after each merge | All PRs append to one shared file. Rebase one PR at a time, in merge order, and file an issue for the cause. |
| The refined issue no longer validates | A section was appended to it. Read the repository's issue validator before adding structure to an issue. |
| Reviewer worktrees pile up | Each review leaves one. Remove them when the PR is merged. |
| A worker looks stalled: no push, no reply for half an hour | A working session gives no signal until it hands back. Check the control-plane log and the pod's CPU use before reminding or re-delegating. |
| An issue nobody started moves to In Review | A merged commit or PR mentioned it with a magic word such as `refs`. Correct its state and name related issues without one. |
| A Linear write fails with "rate limit exceeded" | The hourly budget is shared with other agents on the credential. Nothing was posted: wait, retry, and cut your reads. |
| One thread read returns a very large response | A hand-back comment embeds many screenshots as signed URLs, each returned twice. Read threads with a small limit. |
