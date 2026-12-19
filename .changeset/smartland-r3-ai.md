---
'@basaltkit/ai': patch
---

Project context reads `schema.prisma` through `@basaltkit/generator`'s `parsePrismaSchema()` instead of its own parser.
