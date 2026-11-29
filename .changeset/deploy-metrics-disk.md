---
"@basaltkit/deploy": minor
---

`basalt-deploy metrics` (read-only, no lock): the disks the deploy writes to, memory, load, and Docker's space with this app's images (other apps' images summed, never named). `plan` and `run` now check the disk before the build — a warning below 8 GB free or at 90 %, an error below 3 GB or at 95 %; `--skip=disk` deploys anyway. `attach` on a run log cut by a full disk says so and how the run ended, instead of «run log corrupt».
