# clagentic:triage — Source Adapters

Adapters normalize events from external platforms into the common Event schema. Each adapter lives in `src/adapters/{name}.js`.

## Included adapters

| Adapter | Status | Notes |
|---|---|---|
| `github` | shipped | GitHub REST API + webhook receiver |
| `gitlab` | planned | GitLab REST API |
| `forgejo` | planned | Forgejo/Gitea-compatible REST API |

## Writing an adapter

An adapter module must export:

```js
// src/adapters/myadapter.js — ESM
export const name = 'myadapter'

// --- Poll interface (required) ---
export async function list_events(config, since) { }              // returns Event[]
export async function post_comment(config, event, body) { }
export async function close_item(config, event) { }
export async function close_item_completed(config, event) { }       // close with state_reason='completed'
export async function request_changes(config, event, body) { }
export async function approve_pr(config, event) { }
export async function label_item(config, event, labels) { }         // add labels
export async function unlabel_item(config, event, label) { }        // remove a single label
export async function get_item_labels(config, event) { }            // returns string[] — current labels
export async function list_comments(config, event) { }               // returns raw comment objects
export async function get_default_branch(config, repo) { }           // returns string|null
export async function list_merged_prs(config, repo, since) { }        // returns merged PR Event[]
export async function list_releases(config, repo) { }                 // returns published release Event[]
export async function list_open_prs(config, repo) { }                  // returns open (unmerged) PR Event[]
export async function list_issues_by_label(config, label) { }          // returns open issue Event[] carrying `label`
export function is_repo_in_watch_scope(config, repo) { }               // returns boolean (no network call)
export async function get_release_issues(config, release) { }          // returns { previous_tag, issues }
export async function get_release_by_tag(config, repo, tag) { }        // returns release Event|null
export async function is_own_comment(config, comment) { }              // returns boolean
export async function get_item(config, event) { }                      // returns Event|null
export function get_pr_closing_issues(config, event) { }               // returns { closingIssues, crossRepoRefs }

// --- Webhook interface (required for inbound webhook server) ---
export function verify_webhook(rawBody, headers, secret) { }      // returns boolean
export function get_delivery_id(headers) { }                      // returns string|null
export function normalize_webhook(headers, payload) { }           // returns Event|null
export function is_bot_sender(payload, allowList) { }             // returns boolean
```

`since` is an ISO timestamp string. Return only events newer than `since`.

The adapter must not throw on auth failure from `list_events` — return an empty array and log a warning.

**`close_item_completed(config, event) -> void`**

Close an issue with `state_reason: 'completed'` — distinct from `close_item`'s hardcoded
`not_planned` reason. Used by the release lifecycle transition (`src/lifecycle.js`, T6/
lr-d557): a shipped issue closes as genuinely resolved, not as rejected/declined (the meaning
`close_item` carries for the LLM-assessed `close` action class). Idempotent: PATCHing
`state=closed` on an already-closed issue is a no-op on GitHub's side.

**`unlabel_item(config, event, label) -> void`**

Remove a single label from an item. Additive to the interface — `label_item` (add) and
`unlabel_item` (remove) are separate methods rather than one method with an add/remove flag,
so existing callers of `label_item` are unaffected. Implementations should treat "label not
currently applied" as an idempotent no-op, not an error, since callers enforcing the
single-status invariant (`src/labels.js`) may attempt to remove a label that is already absent.

**`get_item_labels(config, event) -> string[]`**

Fetch the item's current label set fresh from the backend. Used by callers (e.g.
`src/release_notify.js`, DD-013) that must enforce the single-status invariant against
live state rather than a possibly-stale local copy.

**`list_comments(config, event) -> object[]`**

List all comments on an item as raw provider objects. Used by idempotency checks (DD-013)
that need to scan for a prior marker before posting a duplicate comment. Not part of the
poll/webhook ingress path — new comments are already delivered as `issue_comment` events on
the GitHub webhook path.

**`get_default_branch(config, repo) -> string|null`**

Fetch the repo's default branch name. Used by the lifecycle layer (`src/lifecycle.js`, T6/
lr-d557) to decide whether a merged PR's base branch is the default branch — the trigger for
the `status/awaiting-release` transition. The webhook path gets this for free from the
`pull_request` payload's `repository.default_branch` field (carried into
`event.metadata.default_branch` by `normalize_webhook`); the poll path (`list_merged_prs`)
calls this method once per repo since the REST PR-list endpoint does not include it.

**`list_merged_prs(config, repo, since) -> Event[]`**

Poll-path equivalent of the `pull_request` webhook's merged signal: lists closed PRs with a
non-null `merged_at`, normalized the same way as the webhook path (`type: 'pr'`,
`metadata.merged: true`, `metadata.merged_at`, `metadata.default_branch` populated). With
`since`, only PRs merged at or after it are returned and the listing is complete back to it,
however many pull requests were closed in between. Throws when the default branch cannot be
read.

**`list_lifecycle_events(config, since) -> { mergedPrs, releases, openPrs }`**

The sweep's listing across every watched repo. `since` is a timestamp or a function
`(repo) => timestamp`, and bounds the merged PRs only: releases and open PRs are listed up
to the 500-item cap, and `src/lifecycle.js` decides from its record which of them it has already done.

**`list_releases(config, repo) -> Event[]`**

Poll-path equivalent of the `release` webhook's `published` action: lists non-draft releases,
normalized to `type: 'release'` Events (distinct from issue/PR Events — see
`docs/ARCHITECTURE.md`).

**`list_open_prs(config, repo) -> Event[]`** (T10, lr-9e35)

Poll-path equivalent of the `pull_request` webhook's `opened`/`ready_for_review` signals:
lists open (unmerged) PRs. Used by the lifecycle poll cycle to drive the in-progress/
in-review auto-transitions (`src/lifecycle.js`) without repurposing `list_events`'s own
bot/actor/cap filtering, which has no bearing on a deterministic state transition.

**`list_issues_by_label(config, label) -> Event[]`** (T10, lr-9e35)

List every open issue (PRs excluded) carrying the given fully-namespaced label, across
every repo `config.source` resolves to. Used by the stale needs-info auto-close sweep
(`src/stale.js`) to find every issue currently in the `status/needs-info` state.

**`is_repo_in_watch_scope(config, repo) -> boolean`**

Pure, network-free membership check: does `repo` ("owner/repo") fall within the operator's
configured watch scope (`config.source.repos` / `config.source.org`)? Mirrors the same
scoping contract `_resolveRepos` uses internally for polling, factored out as a single-repo
check for callers that only have one candidate repo to validate: `applyReleaseTransition`
(`src/lifecycle.js`) and `release-notice`, which act only on a watched repository. Fails
closed: `repos: ['*']` with no `source.org` set is out of scope for every repo.

**`get_release_issues(config, release) -> { previous_tag, issues }`** (DD-021)

The issues of a release: those of its own repository closed by a pull request merged
between the release before it and this one. Each issue is
`{ repo, number, url, state, state_reason, pulls }` with `state` `open`/`closed`.
`previous_tag` is `null`, with no issues, when there is no earlier release. Every failed
read throws; a rate limit throws with code `rate_limited`.

**`get_release_by_tag(config, repo, tag) -> Event|null`**

The published release of a tag, as `list_releases` normalizes it.

**`get_item(config, event) -> Event|null`** (required for `reply`)

The issue or pull request `event.repo`/`event.number` as a normalized Event, with
`metadata.state` `open`/`closed`; `null` when there is none or it has moved to another
repository. Other failures throw, a rate limit with code `rate_limited`.

**`is_own_comment(config, comment) -> boolean`** (required for release notices and `reply`)

Whether a comment from `list_comments` was written by the identity the adapter posts
with. The release notice counts its marker only in such a comment. With an adapter
that lacks this method no release notice is posted, no label changed and no issue
closed, and the log says so. Comments carry `user.type` (`Bot` for an App).

**Error codes on writes.** `post_comment`, `list_comments`, `label_item`,
`close_item_completed` and `get_item_labels` should raise `rate_limited` for a rate
limit, and `gone` or `locked` when no later attempt can succeed.

### Webhook interface

The inbound webhook server (`src/webhooks/server.js`) is provider-agnostic. It delegates all
provider-specific logic to the adapter via the four webhook interface methods:

**`verify_webhook(rawBody, headers, secret) -> boolean`**

Verify the authenticity of an inbound delivery. The server calls this before parsing the body
or doing anything else with the payload. Returns `true` if the delivery is genuine.

Provider examples:
- GitHub: HMAC-SHA256 of the raw body, compared against `x-hub-signature-256` using `timingSafeEqual`.
- GitLab: plain-text token comparison against `x-gitlab-token`.
- Gitea: similar to GitLab; check `x-gitea-signature`.

The implementation MUST use a timing-safe comparison to prevent side-channel attacks.

**`get_delivery_id(headers) -> string|null`**

Extract a unique delivery identifier from the headers for replay protection.
Return `null` if the provider does not send a delivery ID — the server will skip replay
checking for that delivery.

Provider examples:
- GitHub: `x-github-delivery` (UUID per delivery).
- GitLab: no standard delivery ID — return `null`.

**`normalize_webhook(headers, payload) -> Event|null`**

Map a provider's raw webhook payload to the standard Event schema. The adapter reads
provider-specific headers (such as an event-type header) from `headers` internally.
Return `null` for event types the adapter does not support — the server will acknowledge
the delivery with a 200 and log it as unsupported.

Supported GitHub event types: `issues`, `pull_request`, `issue_comment`,
`pull_request_review`, `release` (T6, lr-d557 — only `action: 'published'` release
deliveries normalize to an Event; other release actions return `null`). A `release` Event
uses `type: 'release'` — distinct from the issue/PR Event shape — and must never be routed
into the LLM-assessment pipeline (`enrich`/`assess` assume issue/PR content). Callers branch
on `event.type` before dispatch; see `docs/ARCHITECTURE.md`.

This method should share normalization logic with the poll path (`list_events` / `_normalize`)
so the Event shape is identical regardless of ingress path.

**`is_bot_sender(payload, allowList) -> boolean`**

Return `true` if the webhook payload represents a bot sender (DD-005). The server
filters bot deliveries at ingress using this method, consistent with the poll path filter
in `list_events`. `allowList` is `config.source.allow_bot_logins`.

**`actor_allowed(config, event) -> boolean`** (optional)

Return `true` if a normalized Event should be processed under the actor-association
filter (DD-008). The server calls this AFTER `normalize_webhook`, so the Event's
`author` and `metadata.author_association` are available. Orthogonal to
`is_bot_sender` — both must pass. If an adapter does not export this method, the
server processes all (non-bot) events (no actor policy). The github adapter also
applies the same decision on the poll path inside `list_events`, and exports the
pure decision function `should_process_actor(config, { author, author_association })`.

**`event_allowed(config, event) -> boolean`** (optional, lr-af2104)

Combined DD-005 (bot) + DD-008 (actor-association) gate evaluated against a
normalized Event alone, without the raw provider payload `is_bot_sender` needs.
`src/cli.js`'s `routeEvent` calls this immediately before routing an event to the
LLM-assessment pipeline (`processEvent`), as a defense-in-depth check for events
that reached `routeEvent` via a path that does not pre-filter bots/internal
actors at fetch time — specifically `list_open_prs`/`list_lifecycle_events`'s
`openPrs` (T10, lr-9e35), which is deliberately unfiltered because its primary
purpose is a deterministic lifecycle transition, not triage; a PR with no linked
issue falls through to the LLM pipeline instead of a transition. Events sourced
from `list_events` or a webhook delivery already passed the equivalent filters at
ingress, so this check is a no-op for them. If an adapter does not export this
method, `routeEvent` processes all events reaching this point unfiltered (matches
pre-lr-af2104 behavior). The github adapter's implementation composes
`is_bot_event(event, allowList)` (the Event-shape counterpart of `is_bot_sender`,
using `metadata.author_type` — `_normalize`'s copy of the raw payload's
`user.type`/`sender.type` — and the same `[bot]`-suffix login heuristic) with
`actor_allowed`.
