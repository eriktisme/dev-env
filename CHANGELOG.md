# @evandam93/dev-env

## 0.8.0

### Minor Changes

- [#20](https://github.com/eriktisme/dev-env/pull/20) [`3cf2638`](https://github.com/eriktisme/dev-env/commit/3cf26381fc329a7db47973a45cf6d74a584d5a2f) Thanks [@eriktisme](https://github.com/eriktisme)! - Let a test name the processes it needs, with `startTestEnvironment('api', { with: ['web'] })`, so a process added to the target later stays stopped with no edit to the test. `without` works as before, and `dev-env affected` reads either list.

## 0.7.0

### Minor Changes

- [#17](https://github.com/eriktisme/dev-env/pull/17) [`8e857e4`](https://github.com/eriktisme/dev-env/commit/8e857e41e7d638c0341574956f378c732805e8d7) Thanks [@eriktisme](https://github.com/eriktisme)! - Give each environment and test lane its own Wrangler dev registry, so a service binding or a Cron Trigger fired through the local explorer reaches only a Worker of the same environment, never one of the same name that another checkout or lane runs.

## 0.6.0

### Minor Changes

- [#14](https://github.com/eriktisme/dev-env/pull/14) [`e9c3151`](https://github.com/eriktisme/dev-env/commit/e9c315162ff011f3efd704e12e40c1c94030add9) Thanks [@eriktisme](https://github.com/eriktisme)! - Add `engine: 'postgres'` for a compose service, which lets a test lane empty its Postgres in place for each file instead of making the container again. The lane snapshots each database once its container is new, and gives every later file its databases back from those copies, dropping any database or role made since, so a file still starts empty and runs its migrations afresh. On the machine it was measured on, a warm lane with Postgres and a Worker now starts a file in about 1.3 seconds rather than 3.2. Without the option, nothing changes.

## 0.5.0

### Minor Changes

- [#12](https://github.com/eriktisme/dev-env/pull/12) [`754874b`](https://github.com/eriktisme/dev-env/commit/754874b1ca29d36ced799e102ac476ab3b40748b) Thanks [@eriktisme](https://github.com/eriktisme)! - Add `dev-env start <target> --lan`, which puts the target's worker services on every network interface so a phone or tablet on the same network can reach them, and reports each one's `lanUrl` in `dev-env info`. Compose services stay on loopback, and a start without `--lan` puts the Workers back on loopback.

## 0.4.0

### Minor Changes

- [#10](https://github.com/eriktisme/dev-env/pull/10) [`d548ee0`](https://github.com/eriktisme/dev-env/commit/d548ee09ecb6e1161f879ede2eafda2ffbf05cec) Thanks [@eriktisme](https://github.com/eriktisme)! - Add a `worker` service kind that runs Cloudflare Workers locally with Wrangler's Miniflare. Every config of a service runs in one process, so a producer Worker's Queue reaches a consumer Worker, service bindings connect them, and Durable Objects, R2, KV and Workflows persist in the environment's data directory. Each Worker's bindings come from the manifest, with `addressOf` to reach another target's running service such as the database, and never from the shell's environment. Wrangler is an optional peer dependency resolved from the target.

## 0.3.0

### Minor Changes

- [#7](https://github.com/eriktisme/dev-env/pull/7) [`f2dca3c`](https://github.com/eriktisme/dev-env/commit/f2dca3cb4c1f2d694253991a029cc1892420e232) Thanks [@eriktisme](https://github.com/eriktisme)! - A target can now select the integration specs of the workspace packages that use its test environment: list them in the manifest's `consumers`, and `dev-env affected` chooses each package's specs by what they import and by what the target's processes run, runs each package's own script with the chosen files, and exits non-zero if any group failed, after running them all. A change to the target's manifest, compose files or settings runs every consumer's specs, and one to a package's own `package.json`, `tsconfig.json` or Vitest config runs only that package's. `specs.always` and `specs.beforeRelease` now accept globs. A spec whose literal `startTestEnvironment` target is another target is refused. Fixed: a `shared` glob with a leading `/` never matched a path inside the target's own directory.

## 0.2.0

### Minor Changes

- [#5](https://github.com/eriktisme/dev-env/pull/5) [`d05c0c9`](https://github.com/eriktisme/dev-env/commit/d05c0c9e7e09e9284b42c94f70671877af0499b6) Thanks [@eriktisme](https://github.com/eriktisme)! - A test file can now wait for a lane slot outside its hook timeout: add `@evandam93/dev-env/lane-slot` to Vitest's `setupFiles`, and the file takes its slot before any of its hooks run, where Vitest puts no timeout, so the `beforeAll` that starts the environment only starts its clock once the slot is held. Before, the wait counted against that hook's timeout, so while another worktree's run held the machine, files failed with `Hook timed out` without any assertion failing. A wait for a slot now gives up after an hour, naming who holds them, and a file that already holds a slot keeps it when it asks again while another file waits to run alone.

## 0.1.2

### Patch Changes

- [#3](https://github.com/eriktisme/dev-env/pull/3) [`6e768ee`](https://github.com/eriktisme/dev-env/commit/6e768eeeeccb416714206fd4833bfdde2a864df3) Thanks [@eriktisme](https://github.com/eriktisme)! - `dev-env affected` and `graphOf` now read only the code git sees under a process's `sources`, tracked or new, and skip what git ignores, such as build output. Before, a build that rewrote its output while the selection read it could fail the selection with ENOENT, and a file deleted while it ran is now read as reaching nothing.

## 0.1.1

### Patch Changes

- [#1](https://github.com/eriktisme/dev-env/pull/1) [`dc91c00`](https://github.com/eriktisme/dev-env/commit/dc91c00d3aac8fd3bccab3c0b791747bad16fe7b) Thanks [@eriktisme](https://github.com/eriktisme)! - `dev-env affected` now runs a spec when a file it imports with a query, such as Vite's `?raw`, changes. Before, the query made the path match no file, so the change ran nothing.
