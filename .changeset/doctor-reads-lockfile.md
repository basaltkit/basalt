---
"create-basalt": patch
---

**`doctor` reads framework versions from `pnpm-lock.yaml`.** It used to list `node_modules/.pnpm`, where an install can leave orphaned folders of versions nothing uses any more, so it reported a package "installed in 2 versions" until `pnpm prune`. With a lockfile it now counts what the lockfile resolves; without one it still reads the store.
