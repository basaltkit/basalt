---
'@basaltkit/deploy': patch
---

An app in a workspace subfolder (`apps/api`, lockfile at the repository root) deploys cleanly. A root lockfile the package manager rewrote during the deploy was never put back (the `git status` pathspec was relative to the app's folder), so the next deploy stopped on its dirty check; it is now restored with root-relative pathspecs. The package manager is detected from the root lockfile too, and the lockfile check (C11) reads it instead of passing in silence.
