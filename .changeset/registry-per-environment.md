---
'@evandam93/dev-env': minor
---

Give each environment and test lane its own Wrangler dev registry, so a service binding or a Cron Trigger fired through the local explorer reaches only a Worker of the same environment, never one of the same name that another checkout or lane runs.
