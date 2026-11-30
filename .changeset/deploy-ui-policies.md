---
'@basaltkit/deploy-ui': minor
---

Deploy policies (deploy 0.13+): when only the policy blocks a plan, a reason field lets the run through as `--override`; a plan that asks for confirmation makes the deploy dialog ask for the app name, sent as `--yes`. Both are validated again before the ssh command is built.
