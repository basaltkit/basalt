---
'@basaltkit/generator': minor
---

`make:* --module=<name>` groups resources in one module: `make:resource Course --module=academic` writes `src/modules/academic/course.*.ts` (and `make:resource Enrollment --module=academic` the next one beside it); the `src/app.ts` wiring and the generated test follow the folder. The name is normalised (`studentRecords` → `student-records`) and a path is refused. New `moduleName()` and `GeneratorOptions.module`. Usage now names `--dir` for what it is: the project root.
