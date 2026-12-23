---
"nookjs": patch
---

Queue concurrent `next()`, `throw()`, and `return()` requests on async generators and process them in order instead of rejecting with "Generator is already executing".
