---
'@evandam93/dev-env': minor
---

Add `dev-env start <target> --lan`, which puts the target's worker services on every network interface so a phone or tablet on the same network can reach them, and reports each one's `lanUrl` in `dev-env info`. Compose services stay on loopback, and a start without `--lan` puts the Workers back on loopback.
