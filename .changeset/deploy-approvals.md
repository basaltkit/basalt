---
'@basaltkit/deploy': minor
---

Two-person approval (`policy.approval`): `basalt-deploy request [--note]` fetches and pins the branch's tip; someone else (another SSH key, or another name without `ExposeAuthInfo`; limited by `approvers`) runs `approve <id>`; the next `run` deploys exactly that commit once, before `expiresHours`. Never overridden. Requests, approvals and the release that used one go to the audit log; `approvals` lists them; `plan` reports the request for the UI.
