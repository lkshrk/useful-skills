# Supervision tick

Create it once per session with the harness's scheduler (`CronCreate` in Claude Code), recurring, about
every 10 minutes on an off minute (`4-59/10 * * * *`). The job dies with the session; the plan says so,
and a new session creates it again. Without a scheduler, run the same steps by hand after every event.

Fill the placeholders and use this as the prompt:

```text
Supervision tick for <goal> (plan: <path to the plan>). Do not stop the work; check and act. Scope: <teams
or projects>; never touch an issue outside it, even when it shows in the shared log. Worker limits:
<total> in total, <n> per repository. The Linear credential may be shared and is rate-limited per hour:
about one Linear read per open issue per tick, with a small limit.
1. Workers: for every issue in scope delegated to dsh that is not Done, read its branch and pull request
   and, until it has handed back (session complete, PR open, last activity not a question; findings you
   sent reopen it), the last activity of its session, newest entries first. Read the dsh control-plane log
   (read-only) for the last 30 minutes with <the cluster MCP log tool, or `kubectl -n <dsh namespace> logs
   deploy/<control plane> --since=30m --timestamps`>, filtered by the ticket hash, the 12-character suffix
   of the worker's branch name (no branch yet: the first "built the tools" line after the delegation). If
   the last activity is a question or a blocker, answer it in the session thread from the plan and the
   issue; if the answer is an owner decision, ask the owner in this session. A silent worker counts as
   stuck only when for 30 minutes the log shows no activity for its ticket AND there is no new commit or
   thread reply AND its pod uses almost no CPU (match the pod by its start time to the ticket's "built the
   tools" log line); if you cannot read these, ask the owner first. Re-delegate only after a reminder in
   the thread was followed by continued silence (say so in the thread, clear the delegate, set it again).
2. Pull requests from delegated issues: review any that was handed back and is not yet reviewed, with at
   most two heavy test runs at once; an open PR without a hand-back is not ready for review. Send findings
   back through the thread. Merge a PR only if the plan records the owner's merge authority, the task is
   not marked as an owner gate, review passed, and CI is green on the approved head; otherwise report it
   as ready and ask. In the merge text, name related issues without a magic word ("see ABC-124"). Keep the
   reviewer's worktree until the merge.
3. Merged since the last tick: verify the rollout and the deployed site with read-only checks.
4. <any long-running job being watched>: if it ended, record its numbers where the plan says.
5. Delegate every unblocked Todo issue in scope that shares no files with running work, while a worker
   slot is free and no owner gate holds it. Before: decisions and state of main are in the issue, its team
   and project map to the repository it changes, its sub-issues are not all finished, it edits no CI
   workflow files the workers may not push. One minute after: read the issue's state and check in the log
   that a worker started. The tick is finished only when no such issue is left or no slot is free.
6. Add any problem with the worker system to <notes file>.
7. Report to the owner in a few lines only what changed since the last tick; if nothing changed, one line.
Never mutate the cluster or write production data in a tick without the owner's go for that step.
```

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
kubectl -n <dsh namespace> logs deploy/<control plane> --since=30m --timestamps | grep -E '<ticket hash>|built the tools|ready:'
kubectl -n <app namespace> get pods --no-headers
kubectl -n <worker namespace> top pods
```

Prometheus answers the CPU question too:
`sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="<worker namespace>"}[10m]))`.

An empty `checks=` or a blank conclusion means CI is still running or never ran on that head. The PR list
does not show a hand-back or a question: only the session does.

## What a session's state means

The last activity decides, not the status alone:

| Session | Meaning |
|---|---|
| Last activity is a question, any status, even `complete` | The worker waits, even if it wrote that it continues with a default. Answer now. |
| `complete`, with a PR and a hand-back reply or the issue In Review | Handed back: review it. |
| `active`, but the log shows no worker start since you delegated | Read the issue's state. Done without a PR: dsh closed it as a parent of finished sub-issues. Otherwise it waits for a slot, which other projects may be using. |
| `stale` | Neither a stall nor a hand-back. Check the PR, the log and the pod. |

## Is the worker alive

A working session is invisible from Linear and GitHub until it hands back. The control plane says more:

- It logs one line per session turn that names the ticket: `built the tools of <session> for Linear
  ticket <hash>`. The hash is the 12-character suffix of the worker's branch name
  (`agent/<slug>-<hash>`) and cannot be derived from the issue. Before the branch exists, match the first
  such line after the delegation by its time.
- The Linear source logs `ready: N sessions, N prompts`. A count of 1 prompt shortly after your thread
  reply means dsh received it.
- A long build or test run logs nothing, often for more than 30 minutes. Before you call a worker stuck,
  read its pod's CPU use: around a core or more is work, close to zero is not.
- Pods come from a pool and do not carry the ticket. Match them by time: the pod whose start, or whose
  repository clone in its own log, falls together with the ticket's `built the tools` line. When two pods
  fit, treat the worker as alive if either is busy.

## Linear budget

Linear allows 2500 requests per hour per credential, and other agents may share yours. Keep to about one
Linear read per open issue per tick: the last activity of its session, with a small limit. The check one
minute after delegating is one read more. Once an issue is handed back, the PR and the log are enough until
you send findings. Never re-read a full issue description. When a write is refused with a rate-limit error
it was not posted: wait and retry it.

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
