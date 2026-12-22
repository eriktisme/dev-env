---
'@evandam93/dev-env': minor
---

Let a test name the processes it needs, with `startTestEnvironment('api', { with: ['web'] })`, so a process added to the target later stays stopped with no edit to the test. `without` works as before, and `dev-env affected` reads either list.
