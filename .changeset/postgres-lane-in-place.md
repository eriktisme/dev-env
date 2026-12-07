---
'@evandam93/dev-env': minor
---

Add `engine: 'postgres'` for a compose service, which lets a test lane empty its Postgres in place for each file instead of making the container again. The lane snapshots each database once its container is new, and gives every later file its databases back from those copies, dropping any database or role made since, so a file still starts empty and runs its migrations afresh. On the machine it was measured on, a warm lane with Postgres and a Worker now starts a file in about 1.3 seconds rather than 3.2. Without the option, nothing changes.
