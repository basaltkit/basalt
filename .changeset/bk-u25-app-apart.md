---
'@basaltkit/deploy': minor
---

The app apart from the deploy (BK-U25).

- `env.privileged: { keys, file? }`: keys written to a second file (default `<stateDir>/privileged.env`, 0600), never to the `.env` the app is given. The deploy reads both and joins them in memory for the roles, the migrations, the pre-migration dump and the restore drill. A privileged key still in the `.env` is moved on the next `env` or `run`, with a backup of both files. C13 stops a deploy whose privileged file is inside the checkout (before `install`, the default one is).
- `pm2({ user })`: the app runs as its own system user, under that user's pm2, driven with `sudo -n -u <user>`; the `.env` goes to its group, 0640. `install` creates the user when missing, adds the deploy user to its group and writes `/etc/sudoers.d/basalt-<app>` (one line, checked by `visudo`). C14 checks on every preflight that the app user reads the checkout and the `.env` and can neither write the checkout nor read the privileged file. The port check (C1) recognises the app user's listener, which `ss -p` does not name for the deploy user. Not combined with `zeroDowntime` yet.
