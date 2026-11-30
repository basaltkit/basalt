# RFC 0013 — `basalt-deploy`: a fleet, deployed batch by batch from the operator's machine

- **Status:** Accepted — implemented in `@basaltkit/deploy-ui`
- **Author:** Marcio Zebedeu
- **Date:** 2026-11-30
- **Affects:** `@basaltkit/deploy-ui` only (targets file, local server, a Fleet screen). `@basaltkit/deploy` is unchanged: each server still runs its own deploy.
- **Builds on:** RFC 0008 (`run --detach`, `attach --follow`), RFC 0009 (the local UI), RFC 0011 (policies, approval)
- **Non-negotiables honoured:** nothing new listens on any server; a fleet is N ordinary deploys, each with its own health check and rollback; nothing is deployed anywhere unless every server's plan is clean

## 1. Why here

An app on several servers (two API nodes behind a balancer, a server per
region) is deployed today one target at a time, by hand. A fleet is the same
deploys, in order, with a stop rule. The deploy-ui already drives each target
over the operator's own ssh; orchestrating them there needs no agent, no
coordinator on a server, and no new trust.

## 2. The design

- `fleets` in the targets file: `{ name, targets: [≥2 target names], batch?: 1–20, protected? }`.
  Renaming or removing a target in the UI updates the fleets.
- **Every plan first**, four at a time. A plan that blocks, asks a question, or
  lacks an approved request (`policy.approval`) stops the fleet before anything is
  deployed anywhere. A plan that asks for a typed confirmation gets `--yes=<app>`:
  the fleet's own confirmation (its name typed when `protected`) stands for it.
- **Batch by batch**: `run --detach` on each server of the batch, each followed to
  its real exit code (`attach --follow`, reconnecting). The first failure in a
  batch stops the batches after it.
- **What went out stays out.** No fleet-wide rollback: each server already rolled
  back its own failed release; the healthy ones serve the new release. The page
  says which is which; History rolls one back if needed.
- **Stop** ends the fleet after the batch that runs: its runs go on on their
  servers, nothing new starts.
- The local server keeps the last ten fleet deploys of the session; the page
  polls them every two seconds while one runs.

## 3. Not done

- A headless fleet (`basalt-deploy-ui fleet <name>` for CI).
- Editing fleets in the UI (they are edited in the targets file).
