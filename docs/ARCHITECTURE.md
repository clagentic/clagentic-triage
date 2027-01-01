# clagentic:triage — Architecture

## Overview

clagentic:triage is a pipeline that ingests inbound signals from external collaboration platforms (GitHub, GitLab, etc.), runs LLM-based triage assessment, and routes the result to one or more action targets.

The pipeline is intentionally human-in-the-loop by default. The LLM produces a verdict and suggested action. That suggestion either waits for human approval or executes automatically if `auto_approve` is enabled for that action class in config.

## Pipeline

```
Source (GitHub/GitLab/...)
  → Adapter (normalize to Event)
    → Enricher (fetch context: repo intent file, recent history, contributor profile)
      → Assessor (LLM: does this meet intent? what action?)
        → Router (map verdict → action class)
          → Approval gate (human OR auto, per action class config)
            → Dispatcher (Jira / Linear / GitHub Issues / webhook / ...)
              → Hook (optional: Slack, custom webhook, etc.)
```

## Interfaces

### Adapter

Every source adapter exports:

```js
{
  list_events(config, since)        // → Event[]
  post_comment(config, event, body) // → void
  close_item(config, event)         // → void
  request_changes(config, event, body) // → void
  approve_pr(config, event)         // → void
  label_item(config, event, labels) // → void
}
```

Event schema (normalized):

```js
{
  id: string,
  type: 'issue' | 'pr' | 'pr_comment' | 'issue_comment',
  title: string,
  body: string,
  author: string,
  created_at: string,
  url: string,
  source: string,          // adapter name, e.g. 'github'
  repo: string,            // owner/repo
  metadata: {}             // adapter-specific extras
}
```

### Assessor

The assessor takes an enriched event and a config-defined intent specification and returns:

`approve`/`request_changes` are valid only for `type: 'pr'` events — see
[docs/ACTION_CLASSES.md](ACTION_CLASSES.md) for the full class × type matrix. If the LLM emits
a class invalid for the event's type (model non-compliance with the prompt's constraint), the
assessor re-routes the Assessment to `verdict: 'escalate'` before it ever reaches the router or
queue (DD-017, `docs/DESIGN-DECISIONS.md`).

```js
{
  verdict: 'accept' | 'needs_changes' | 'reject' | 'escalate' | 'defer',
  confidence: 0.0–1.0,
  reasoning: string,
  suggested_action: {
    // T7 (lr-f0f2): one or more action classes — a single verdict may
    // comment, set a status label, and dispatch atomically. Legacy callers
    // that still emit a singular `class: string` are normalized to a
    // one-element `classes` array by src/llm.js.
    classes: Array<'approve' | 'respond' | 'request_changes' | 'close' | 'dispatch' | 'escalate'>,
    body: string | null,      // comment/response text if applicable
    dispatch_target: string | null,
    // labels may include a status/* transition AND intake kind/*, priority/*,
    // area/* suggestions (T10, lr-9e35) in the same verdict. Applying an
    // intake label is gated per-axis by config.label_auto_approve — see
    // docs/CONFIG.md — independent of the status axis's own auto_approve/
    // auto_label gate.
    labels: string[]
  },
  model_used: string
}
```

### Dispatcher

Every backend dispatcher exports:

```js
{
  create_task(config, event, assessment) // → { id, url }
  update_task(config, task_id, patch)   // → void
}
```

### Hook

Optional integration hooks. Each hook exports:

```js
{
  name: string,
  on_assessment(config, event, assessment) // → void (fire and forget)
  on_action_taken(config, event, action)   // → void
}
```

## Module layout

```
src/
  adapters/
    github.js       # GitHub source adapter — poll + webhook interface
    index.js        # Adapter registry / loader
  config/
    loader.js       # Config loader, env-var merging, schema validation
    index.js        # Config module entry point
  webhooks/
    server.js       # Provider-agnostic inbound webhook server
  assessment_retry.js # Retry schedule for failed model calls
  assessor.js       # LLM assessment: enriched event + intent → verdict
  enricher.js       # Context enrichment: intent file, repo context files
  llm.js            # LLM runner dispatch (claude-cli / anthropic-api / openai-compatible / clagentic-router)
  pipeline.js       # Pipeline orchestrator: event → enrich → assess → route → dispatch
  queue.js          # Pending-queue read/write (JSONL)
  router.js         # Verdict → action class mapping
  yaml.js           # YAML parser wrapper
  cli.js            # CLI entry point (clagentic-triage binary)
  index.js          # Library entry point
tests/
docs/
```

Dispatchers, hooks, and additional backends are config-loaded external modules;
no concrete backend implementations ship in-tree. Only generic reference dispatchers
(`webhook`, `noop`) are planned as in-tree examples.

## Model selection

The `config.runner` field selects the LLM backend; `config.model` is the model hint
passed to that backend. See [CONFIG.md](CONFIG.md) for the full runner reference.

## Human-in-the-loop

The approval gate checks `config.auto_approve[]`. Each entry is an action class (`approve`, `respond`, `close`, `dispatch`, `escalate`). If the assessed action class appears in `auto_approve`, it executes immediately. Otherwise the verdict is written to the pending queue for human review.

The pending queue is a simple JSONL file (or pluggable store) that a human reviews and approves/overrides via CLI or web UI.

Each pending item says why it waits in `queue_reason`: `awaiting_approval`, `awaiting_info`,
`low_confidence`, `dispatch`, `escalate`, `assessment_failed` or `left_open_at_release` (an
issue a stable release left open because a person wrote after the beta notice; it carries
no assessment).

### Answered issues

`reply` gives every pending entry of the issue the final status `answered`, with the
address of the comment; it adds an `answered` record when none was pending or the newest
entry is still not answered. The poll does not assess such an issue again until a person,
not an App or bot, writes a comment that was not in the thread `reply` read. Then the
whole thread is assessed and gives a new entry that names the answered one. Comments are
read only when the issue was updated after that read, so the answer itself causes one read.

A release notice answers an issue too, whether it is posted now or stands there already:
the pending entries queued before the notice become `answered`, with the address of the
notice and `resolved_action` `release_notice`. No record is added. None is taken off when a
person, not an App or bot, wrote after any release notice of triage on the issue.

### Failed model calls

`assessment_failed` is not a verdict: the model gave no usable answer (unreachable, error exit,
timeout, unreadable or incomplete response). The assessment carries
`assessment_failed: { code, message }`, and the item carries `retry: { attempts, next_at }`.
Nothing is executed or labelled for it, whatever `auto_approve` says.

A poll assesses the item again once `next_at` has passed, if it lists the event. The same entry is
rewritten: with a real verdict it is routed by the normal rules and loses `retry`. The wait is
5 minutes after the first failure and doubles to at most 60 minutes. After 12 attempts (about
8 hours) `next_at` is `null`, hooks run, and the item stays pending for a person.
An item resolved while the model is being asked keeps that resolution, and nothing is executed.

## Dispatch hooks — universality

Hooks are config-declared modules. A hook module is any file/package that exports the hook interface above. The `clagentic:console` push hook is one example. A Slack notification hook is another. They are loaded dynamically from the hook paths declared in config — no built-in knowledge of any specific hook.

This means adding a new push target requires only:
1. Writing a module that exports the hook interface.
2. Declaring it in `config.hooks[]`.

No core changes required.
