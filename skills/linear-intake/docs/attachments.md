# Attachments

How an agent adds screenshots, recordings, logs and other files to a Linear issue. The agent
uploads the bytes itself with `curl`; only tiny files may go through a Linear MCP tool.

## Attach Or Embed

| Goal | Tools | Result |
|---|---|---|
| Evidence on the issue | `PrepareFileUpload` then `CreateAttachmentFromUpload` | file listed under the issue's Resources |
| Image or file inside Markdown (description, comment, document) | `PrepareFileUpload`, then the Markdown write | `assetUrl` or markdown in the body; not in Resources |

Written findings belong in the issue description or a Linear Document (`CreateDocument`), not in a file.

## Attach A File

Do these steps for one file at a time.

1. Call `PrepareFileUpload(filename, contentType, size)` with the exact byte size. It returns
   `uploadRequest.url`, `uploadRequest.headers`, `expiresInSeconds`, `assetUrl` and `markdown`. The result only lands in your context: write
   it verbatim to `prepare.json` with your file-write tool.
2. Upload the raw bytes within `expiresInSeconds`, building the headers from that file, never by hand
   (`Content-Type` is one of them):

   ```sh
   bash <<'SH'
   set -euo pipefail
   H=(); while IFS= read -r l; do H+=("$l"); done < <(jq -r '.uploadRequest.headers | to_entries[] | "-H\n\(.key): \(.value)"' prepare.json)
   [ "${#H[@]}" -gt 0 ] || { echo "no upload headers" >&2; exit 1; }
   curl -sS --fail-with-body -X PUT --data-binary @shot.png "${H[@]}" "$(jq -r .uploadRequest.url prepare.json)"
   SH
   ```

   Needs `bash`, `jq` and `curl`; the explicit `bash` keeps it working from zsh, and it runs on bash 3.2.

   Any non-2xx status makes `curl` exit non-zero; stop and report it.
3. Call `CreateAttachmentFromUpload(issue, assetUrl, title?, subtitle?)`; `issue` is `{"id": "<UUID>"}`, not
   the identifier (`ABC-123`).

To embed instead, skip step 3 and put the returned `markdown` or `assetUrl` in the body of `PostComment`, the
content of `CreateDocument` or `UpdateDocument`, or the issue description.

## Pitfalls

- Send every header in `uploadRequest.headers` verbatim, with the same names, casing and values. A missing
  or changed header returns HTTP 403.
- The signed URL expires after `expiresInSeconds`. Prepare, PUT and finalize one file before starting the next.
- Never base64-encode the file or pass its bytes through model text, except as below.
- Do not also add `assetUrl` to the issue's links in `UpdateIssue`.

## Tiny Files Without A Shell

`CreateFile(name, mimeType, encoding, content)` takes text as `utf-8` or raw bytes as `base64`, for when no
upload over HTTP is possible; the whole request must stay under 1 MiB. Produce base64 with a command, never by
writing it out yourself. It returns the asset URL: embed it, or attach it with step 3.

## Remove A Link

`DeleteAttachment` removes a Resources link; take the attachment ID from the issue's `attachments` field
(`RetrieveEntities`). The tools cannot edit
or permanently delete the stored file.

## Who Can

- Agents on the full Linear MCP server can attach and embed.
- Omnigent runner sessions on the guarded Linear server cannot upload (reads and comments only). Put the
  evidence on the PR instead: PNGs on a `pr-assets/<task-branch>` branch, linked by blob URL in a PR
  comment, then link the PR from a Linear comment.
- Read-only agents cannot.

Without upload access, say so and name where the evidence lives; do not conclude that attachments are
impossible.
