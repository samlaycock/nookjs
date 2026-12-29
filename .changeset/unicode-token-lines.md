---
"nookjs": patch
---

Recognize Unicode whitespace and line terminators when scanning tokens and comments. This fixes statements lost after a CR-only line comment and incorrect statement line numbers. Quoted strings now reject raw carriage returns and support line continuations.
