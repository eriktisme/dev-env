import { execFile, spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import {
  startTestEnvironment,
  type TestEnvironmentOptions,
} from './test-environment.ts'

const exec = promisify(execFile)

/*
 * Lane slots and shared services are machine-wide, so these tests keep theirs
 * apart from real runs, and every command they run inherits it.
 */
process.env.DEV_ENV_HOME = mkdtempSync(join(tmpdir(), 'dev-env-home-'))

/*
 * One Wrangler registry for every Worker these tests start, as the machine's
 * would be, so a Worker that escapes its environment reaches another test's
 * rather than a developer's own.
 */
process.env.WRANGLER_REGISTRY_PATH = mkdtempSync(
  join(tmpdir(), 'dev-env-registry-')
)
process.env.CLOUDFLARE_DEV_REGISTRY_PATH = process.env.WRANGLER_REGISTRY_PATH

/*
 * The built package, as a user installs it: its command line, and its entry
 * point for a test that holds a lane. `pnpm build` runs first.
 */
const CLI = fileURLToPath(new URL('../bin/dev-env.js', import.meta.url))
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const LANE_SLOT = fileURLToPath(
  new URL('../dist/lane-slot.js', import.meta.url)
)
const VITEST = fileURLToPath(
  new URL('../node_modules/vitest/vitest.mjs', import.meta.url)
)

interface CliResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const cli = async (cwd: string, ...args: string[]): Promise<CliResult> => {
  try {
    const { stdout, stderr } = await exec(process.execPath, [CLI, ...args], {
      cwd,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as CliResult & { readonly code: number }
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr }
  }
}

const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd })

const STORE_COMPOSE = `services:
  store:
    image: busybox:1.37
    command: sh -c "echo ok > /data/health.txt && httpd -f -p 8080 -h /data"
    ports:
      - '127.0.0.1:\${STORE_PORT:?allocated by dev-env}:8080'
    volumes:
      - data:/data
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '-', 'http://127.0.0.1:8080/health.txt']
      interval: 1s
      timeout: 2s
      retries: 30
volumes:
  data:
`

const STORE_MANIFEST = `export default { services: { store: { kind: 'compose' } } }\n`

const CACHE_SERVICE = `  cache:
    image: busybox:1.37
    command: sh -c "echo cache > /tmp/health.txt && httpd -f -p 8080 -h /tmp"
    ports:
      - '127.0.0.1:\${CACHE_PORT:?allocated by dev-env}:8080'
    healthcheck:
      test: ['CMD', 'wget', '-q', '-O', '-', 'http://127.0.0.1:8080/health.txt']
      interval: 1s
      timeout: 2s
      retries: 30
`

const STORE_AND_CACHE_COMPOSE = STORE_COMPOSE.replace(
  'services:\n',
  `services:\n${CACHE_SERVICE}`
)

const STORE_AND_CACHE_MANIFEST = `export default { services: { store: { kind: 'compose' }, cache: { kind: 'compose' } } }\n`

const STORE_AND_SHARED_CACHE_MANIFEST = `export default { services: { store: { kind: 'compose' }, cache: { kind: 'compose', shared: true } } }\n`

// Starts a test environment in its own process and keeps that process alive, as a test file does while it runs.
const LANE_HOLDER = `import { startTestEnvironment } from ${JSON.stringify(
  ENTRY
)}
await startTestEnvironment('store', { cwd: process.argv[2], lane: Number(process.argv[3]) })
console.log('started')
setInterval(() => {}, 1e6)
`

/*
 * A test file as a user writes one, run by Vitest with the package's setup
 * file and a hook timeout shorter than its wait for a slot. Globals, because
 * the workspace has no Vitest of its own to import.
 */
const WAITING_HOOK_TIMEOUT_MS = 15_000

const WAITING_SPEC = `import { startTestEnvironment } from ${JSON.stringify(ENTRY)}
let environment
beforeAll(async () => {
  environment = await startTestEnvironment('store')
})
it('starts once a slot is free', () => {
  expect(environment.services.store.running).toBe(true)
})
`

const WAITING_CONFIG = `export default {
  test: {
    globals: true,
    include: ['waits.spec.mjs'],
    setupFiles: [${JSON.stringify(LANE_SLOT)}],
    hookTimeout: ${WAITING_HOOK_TIMEOUT_MS},
  },
}
`

// Its setup reads the store, so a line holding "ok" proves the store was healthy first, and each line is one run.
const STORE_WITH_SETUP_MANIFEST = `import { appendFileSync } from 'node:fs'
export default {
  services: { store: { kind: 'compose' } },
  setup: async ({ ports }) => {
    const health = await (await fetch('http://127.0.0.1:' + ports.store + '/health.txt')).text()
    appendFileSync(new URL('./setup.txt', import.meta.url), health)
  },
}
`

const FAILING_SETUP_MANIFEST = `export default {
  services: { store: { kind: 'compose' } },
  setup: async () => { throw new Error('no migrations') },
}
`

const WEB_SERVER = `import { createServer } from 'node:http'
createServer((_, response) => response.end('web ok')).listen(process.env.PORT, '127.0.0.1')
`

const WEB_MANIFEST = `export default {
  services: {
    web: {
      kind: 'process',
      command: () => [process.execPath, 'server.mjs'],
      readinessPath: '/',
    },
  },
}
`

const TWO_WEBS_MANIFEST = `const web = {
  kind: 'process',
  command: () => [process.execPath, 'server.mjs'],
  readinessPath: '/',
}
export default { services: { web, extra: web } }
`

// A manifest written as TypeScript, importing its command through a tsconfig path and without an extension.
const TYPED_MANIFEST = `import { command, type Command } from '@/command'
const web: { kind: 'process'; command: Command; readinessPath: string } = {
  kind: 'process',
  command,
  readinessPath: '/',
}
export default { services: { web } }
`

const TYPED_COMMAND = `export type Command = (context: { readonly port: number }) => readonly string[]
export const command: Command = () => [process.execPath, 'server.mjs']
`

const TYPED_TSCONFIG = `{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }
`

// Asks the running web server, so a line holding "web ok" proves every process was ready first, and each line is one run.
const WEB_WITH_AFTER_START_MANIFEST = `import { appendFileSync } from 'node:fs'
export default {
  services: {
    web: {
      kind: 'process',
      command: () => [process.execPath, 'server.mjs'],
      readinessPath: '/',
    },
  },
  afterStart: async ({ ports }) => {
    const answer = await (await fetch('http://127.0.0.1:' + ports.web + '/')).text()
    appendFileSync(new URL('./after-start.txt', import.meta.url), answer + '\\n')
  },
}
`

// Counts its own starts in its data directory, as a local database would keep its rows.
const COUNTING_SERVER = `import { createServer } from 'node:http'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const file = join(process.argv[2], 'starts')
const starts = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1
writeFileSync(file, String(starts))
createServer((_, response) => response.end(String(starts))).listen(process.env.PORT, '127.0.0.1')
`

const COUNTING_MANIFEST = `export default {
  services: {
    web: {
      kind: 'process',
      command: ({ dataDirectory }) => [process.execPath, 'server.mjs', dataDirectory],
      readinessPath: '/',
    },
  },
}
`

const CRASH_MANIFEST = `export default {
  services: {
    web: {
      kind: 'process',
      command: () => [process.execPath, '-e', 'console.error("boom"); process.exit(3)'],
      readinessPath: '/',
    },
  },
}
`

// Its shell records its own pid, so a test can kill it and leave the server behind.
const SHELL_WRAPPED_MANIFEST = `export default {
  services: {
    web: {
      kind: 'process',
      command: () => ['sh', '-c', process.execPath + ' server.mjs & echo $$ > leader.pid; wait'],
      readinessPath: '/',
    },
  },
}
`

// A producer that queues a job and a consumer that stores it, in one worker service, so the queue between them is the same Miniflare's.
const PRODUCER_WORKER = `export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/send') {
      await env.JOBS.send({ id: url.searchParams.get('id') })
      return new Response('queued')
    }
    if (url.pathname === '/stored') return env.CONSUMER.fetch(new Request('http://consumer/stored?id=' + url.searchParams.get('id')))
    return new Response('producer ' + String(env.LEAKED_SECRET))
  },
}
`

// It records what it was bound to beside each job, to show what a Worker is handed.
const CONSUMER_WORKER = `export default {
  async queue(batch, env) {
    for (const message of batch.messages) {
      await env.STORE.put('job-' + message.body.id, env.DATABASE_ADDRESS + '|' + env.API_SECRET + '|' + String(env.LEAKED_SECRET))
      message.ack()
    }
  },
  async fetch(request, env) {
    return new Response(String(await env.STORE.get('job-' + new URL(request.url).searchParams.get('id'))))
  },
}
`

const PRODUCER_CONFIG = JSON.stringify({
  name: 'producer',
  main: './producer.mjs',
  compatibility_date: '2025-01-01',
  queues: { producers: [{ binding: 'JOBS', queue: 'jobs' }] },
  services: [{ binding: 'CONSUMER', service: 'consumer' }],
})

const CONSUMER_CONFIG = JSON.stringify({
  name: 'consumer',
  main: './consumer.mjs',
  compatibility_date: '2025-01-01',
  kv_namespaces: [{ binding: 'STORE', id: 'store' }],
  queues: { consumers: [{ queue: 'jobs', max_batch_timeout: 1 }] },
})

const EDGE_MANIFEST = `export default {
  services: {
    edge: {
      kind: 'worker',
      configs: ['producer.json', 'consumer.json'],
      readinessPath: '/',
      sources: ['.'],
      bindings: async ({ worker, addressOf }) =>
        worker === 'consumer'
          ? { DATABASE_ADDRESS: await addressOf('store', 'store'), API_SECRET: 'local-secret' }
          : {},
    },
  },
}
`

const EDGE = {
  edge: {
    'dev-env.ts': EDGE_MANIFEST,
    'producer.json': PRODUCER_CONFIG,
    'consumer.json': CONSUMER_CONFIG,
    'producer.mjs': PRODUCER_WORKER,
    'consumer.mjs': CONSUMER_WORKER,
  },
}

// Two worker services, each its own process, so the front reaches the back only through the registry.
const FRONT_WORKER = `export default {
  async fetch(request, env) {
    const back = await env.BACK.fetch(new Request('http://back/'))
    return new Response(env.ENVIRONMENT + ' reached ' + (await back.text()))
  },
}
`

// It answers with its environment, and records the environment whose Cron Trigger ran it.
const BACK_WORKER = `export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/ran') return new Response(String(await env.STORE.get('ran')))
    return new Response(env.ENVIRONMENT)
  },
  async scheduled(controller, env) {
    await env.STORE.put('ran', env.ENVIRONMENT)
  },
}
`

const FRONT_CONFIG = JSON.stringify({
  name: 'front',
  main: './front.mjs',
  compatibility_date: '2025-01-01',
  services: [{ binding: 'BACK', service: 'back' }],
})

const BACK_CONFIG = JSON.stringify({
  name: 'back',
  main: './back.mjs',
  compatibility_date: '2025-01-01',
  kv_namespaces: [{ binding: 'STORE', id: 'store' }],
  triggers: { crons: ['0 * * * *'] },
})

const PAIR_MANIFEST = `export default {
  services: {
    back: {
      kind: 'worker',
      configs: ['back.json'],
      readinessPath: '/',
      sources: ['.'],
      bindings: async ({ environmentName }) => ({ ENVIRONMENT: environmentName }),
    },
    front: {
      kind: 'worker',
      configs: ['front.json'],
      readinessPath: '/',
      sources: ['.'],
      bindings: async ({ environmentName }) => ({ ENVIRONMENT: environmentName }),
    },
  },
}
`

const PAIR = {
  pair: {
    'dev-env.ts': PAIR_MANIFEST,
    'front.json': FRONT_CONFIG,
    'back.json': BACK_CONFIG,
    'front.mjs': FRONT_WORKER,
    'back.mjs': BACK_WORKER,
  },
}

type Files = Readonly<Record<string, string>>

const cleanups: (() => Promise<unknown>)[] = []

// Every target is a workspace under apps/, which the root package.json declares.
const writeRoot = (root: string): void =>
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ private: true, workspaces: ['apps/*'] })
  )

const writeTarget = (root: string, name: string, files: Files): void => {
  const directory = join(root, 'apps', name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ name, private: true, type: 'module' })
  )
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(directory, file), content)
  }
}

const createWorkspace = async (
  targets: Readonly<Record<string, Files>>
): Promise<string> => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dev-env-')))
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }))
  await git(root, 'init', '--quiet')
  writeRoot(root)
  for (const [name, files] of Object.entries(targets)) {
    writeTarget(root, name, files)
    cleanups.unshift(() => cli(root, 'reset', name))
    cleanups.unshift(() => cli(root, 'reset', name, '--test'))
  }
  return root
}

const addWorktree = async (
  root: string,
  targets: Readonly<Record<string, Files>>
): Promise<string> => {
  await git(
    root,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'init'
  )
  const worktree = `${root}-worktree`
  await git(root, 'worktree', 'add', '--quiet', '-b', 'sibling', worktree)
  cleanups.push(async () => rmSync(worktree, { recursive: true, force: true }))
  writeRoot(worktree)
  for (const [name, files] of Object.entries(targets)) {
    writeTarget(worktree, name, files)
    cleanups.unshift(() => cli(worktree, 'reset', name))
  }
  return worktree
}

const info = async (cwd: string) => {
  const result = await cli(cwd, 'info', '--json')
  expect(result.code).toBe(0)
  return JSON.parse(result.stdout) as {
    readonly environments: readonly {
      readonly target: string
      readonly mode: string
      readonly composeProject?: string
      readonly services: Readonly<
        Record<
          string,
          {
            readonly port: number
            readonly running: boolean
            readonly lanUrl?: string
          }
        >
      >
    }[]
  }
}

const portOf = async (
  cwd: string,
  target: string,
  service: string,
  mode = 'dev'
): Promise<number> => {
  const { environments } = await info(cwd)
  const environment = environments.find(
    (candidate) => candidate.target === target && candidate.mode === mode
  )
  const port = environment?.services[service]?.port
  if (port === undefined) throw new Error(`${target}/${service} has no port`)
  return port
}

const get = (port: number, path: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}${path}`)

const seedStore = async (
  root: string,
  project: string,
  value: string,
  { service = 'store', directory = '/data' } = {}
): Promise<void> => {
  await exec(
    'docker',
    [
      'compose',
      '--project-name',
      project,
      '--file',
      join(root, 'apps/store/compose.yaml'),
      'exec',
      service,
      'sh',
      '-c',
      `echo ${value} > ${directory}/seed.txt`,
    ],
    { env: { ...process.env, STORE_PORT: '1', CACHE_PORT: '1' } }
  )
}

const composeProject = async (root: string, mode = 'dev'): Promise<string> => {
  const { environments } = await info(root)
  const project = environments.find(
    (environment) => environment.target === 'store' && environment.mode === mode
  )?.composeProject
  if (project === undefined) throw new Error('store has no compose project')
  return project
}

const killLeader = async (root: string): Promise<number> => {
  const pid = Number(readFileSync(join(root, 'apps/web/leader.pid'), 'utf8'))
  process.kill(pid, 'SIGKILL')
  while (isRunning(pid)) await sleep(50)
  return pid
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const STORE = {
  store: { 'compose.yaml': STORE_COMPOSE, 'dev-env.ts': STORE_MANIFEST },
}
const WEB = { web: { 'dev-env.ts': WEB_MANIFEST, 'server.mjs': WEB_SERVER } }

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('compose services', () => {
  it('returns only once healthy, keeps data across stop, wipes it on reset', async () => {
    const root = await createWorkspace(STORE)

    const started = await cli(root, 'start', 'store')
    expect(started.stderr).toBe('')
    expect(started.code).toBe(0)

    const port = await portOf(root, 'store', 'store')
    expect(await (await get(port, '/health.txt')).text()).toBe('ok\n')

    await seedStore(root, await composeProject(root), 'kept')

    expect((await cli(root, 'stop', 'store')).code).toBe(0)
    await expect(get(port, '/health.txt')).rejects.toThrow()

    expect((await cli(root, 'start', 'store')).code).toBe(0)
    expect(await portOf(root, 'store', 'store')).toBe(port)
    expect(await (await get(port, '/seed.txt')).text()).toBe('kept\n')

    expect((await cli(root, 'reset', 'store')).code).toBe(0)
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    expect((await get(port, '/seed.txt')).status).toBe(404)
  })

  it('refuses a service without a healthcheck or published off loopback', async () => {
    const root = await createWorkspace({
      unhealthy: {
        'dev-env.ts': `export default { services: { box: { kind: 'compose' } } }\n`,
        'compose.yaml': `services:
  box:
    image: busybox:1.37
    command: sleep 60
    ports:
      - '127.0.0.1:\${BOX_PORT:?}:8080'
`,
      },
      exposed: {
        'dev-env.ts': `export default { services: { box: { kind: 'compose' } } }\n`,
        'compose.yaml': `services:
  box:
    image: busybox:1.37
    command: sleep 60
    ports:
      - '\${BOX_PORT:?}:8080'
    healthcheck:
      test: ['CMD', 'true']
`,
      },
    })

    const unhealthy = await cli(root, 'start', 'unhealthy')
    expect(unhealthy.code).toBe(1)
    expect(unhealthy.stderr).toContain('needs a healthcheck')

    const exposed = await cli(root, 'start', 'exposed')
    expect(exposed.code).toBe(1)
    expect(exposed.stderr).toContain('must publish its port on 127.0.0.1')
  })

  it('keeps two checkouts apart, and stopping one leaves the other running', async () => {
    const root = await createWorkspace(STORE)
    const sibling = await addWorktree(root, STORE)

    expect((await cli(root, 'start', 'store')).code).toBe(0)
    expect((await cli(sibling, 'start', 'store')).code).toBe(0)

    const port = await portOf(root, 'store', 'store')
    const siblingPort = await portOf(sibling, 'store', 'store')
    expect(siblingPort).not.toBe(port)
    expect(await composeProject(sibling)).not.toBe(await composeProject(root))

    expect((await cli(sibling, 'stop')).code).toBe(0)
    await expect(get(siblingPort, '/health.txt')).rejects.toThrow()
    expect((await get(port, '/health.txt')).status).toBe(200)
  })

  it('removes what a deleted worktree left running on the next start', async () => {
    const root = await createWorkspace(STORE)
    const sibling = await addWorktree(root, STORE)
    expect((await cli(sibling, 'start', 'store')).code).toBe(0)
    const project = await composeProject(sibling)

    rmSync(sibling, { recursive: true, force: true })
    await git(root, 'worktree', 'prune')
    expect((await cli(root, 'start', 'store')).code).toBe(0)

    const left = async (...args: string[]) =>
      (
        await exec('docker', [
          ...args,
          '--quiet',
          '--filter',
          `label=com.docker.compose.project=${project}`,
        ])
      ).stdout.trim()
    expect(await left('ps', '--all')).toBe('')
    expect(await left('network', 'ls')).toBe('')
    expect(await left('volume', 'ls')).toBe('')
  })

  it('runs a test environment beside dev without touching its data', async () => {
    const root = await createWorkspace(STORE)
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    const devPort = await portOf(root, 'store', 'store')
    await seedStore(root, await composeProject(root), 'dev-data')

    const environment = await startTestEnvironment('store', { cwd: root })
    const testPort = environment.services.store?.port as number
    expect(testPort).not.toBe(devPort)
    expect((await get(testPort, '/seed.txt')).status).toBe(404)

    await environment.stop()
    await expect(get(testPort, '/health.txt')).rejects.toThrow()
    expect(await (await get(devPort, '/seed.txt')).text()).toBe('dev-data\n')

    const { environments } = await info(root)
    expect(environments.map((candidate) => candidate.mode)).toEqual(['dev'])
  })

  it('lets a test stop one service and bring it back with its data and port', async () => {
    const root = await createWorkspace(STORE)
    const environment = await startTestEnvironment('store', { cwd: root })
    const port = environment.services.store?.port as number
    await seedStore(root, await composeProject(root, 'test'), 'survives')

    await environment.stopService('store')
    await expect(get(port, '/health.txt')).rejects.toThrow()

    await environment.startService('store')
    expect(await (await get(port, '/seed.txt')).text()).toBe('survives\n')

    await expect(environment.stopService('missing')).rejects.toThrow(
      'has no service "missing"'
    )
    await environment.stop()
  })

  it('starts only the processes a test asks for, or all but the ones it leaves out', async () => {
    const root = await createWorkspace({
      web: { 'server.mjs': WEB_SERVER, 'dev-env.ts': TWO_WEBS_MANIFEST },
    })
    const runningOf = async (options: TestEnvironmentOptions) => {
      const { services } = await startTestEnvironment('web', {
        cwd: root,
        ...options,
      })
      return Object.keys(services).filter((name) => services[name]?.running)
    }

    expect(await runningOf({ with: ['web'] })).toEqual(['web'])
    expect(await runningOf({ without: ['web'] })).toEqual(['extra'])
    await expect(runningOf({ with: ['wbe'] })).rejects.toThrow(
      'no process service "wbe"'
    )
    await expect(
      runningOf({ with: ['web'], without: ['extra'] })
    ).rejects.toThrow('`with` or `without`, not both')
  })

  it('gives the next test file a warm lane on the same ports, emptied', async () => {
    const root = await createWorkspace(STORE)
    const first = await startTestEnvironment('store', { cwd: root, lane: 1 })
    await seedStore(
      root,
      await composeProject(root, 'test'),
      'from-the-last-file'
    )

    const next = await startTestEnvironment('store', { cwd: root, lane: 1 })
    const storePort = next.services.store?.port as number
    expect(storePort).toBe(first.services.store?.port)
    expect((await get(storePort, '/seed.txt')).status).toBe(404)
  })

  it('runs a shared service once for every checkout, lane and mode, and keeps its data', async () => {
    const files = {
      store: {
        'compose.yaml': STORE_AND_CACHE_COMPOSE,
        'dev-env.ts': STORE_AND_SHARED_CACHE_MANIFEST,
      },
    }
    const root = await createWorkspace(files)
    const sibling = await addWorktree(root, files)
    cleanups.unshift(() => cli(sibling, 'reset', 'store', '--test'))
    const one = await startTestEnvironment('store', { cwd: root, lane: 1 })
    const cachePort = one.services.cache?.port as number
    const { stdout } = await exec('docker', [
      'ps',
      '--filter',
      `publish=${cachePort}`,
      '--format',
      '{{.Names}}\t{{.Label "com.docker.compose.project"}}',
    ])
    const [container = '', sharedProject = ''] = stdout.trim().split('\t')
    cleanups.push(() =>
      exec('docker', [
        'compose',
        '--project-name',
        sharedProject,
        'down',
        '--volumes',
      ])
    )
    await exec('docker', [
      'exec',
      container,
      'sh',
      '-c',
      'echo kept > /tmp/seed.txt',
    ])

    const two = await startTestEnvironment('store', { cwd: root, lane: 2 })
    const next = await startTestEnvironment('store', { cwd: root, lane: 1 })
    const elsewhere = await startTestEnvironment('store', {
      cwd: sibling,
      lane: 1,
    })
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    for (const environment of [two, next, elsewhere])
      expect(environment.services.cache?.port).toBe(cachePort)
    expect(await portOf(root, 'store', 'cache')).toBe(cachePort)
    expect(await (await get(cachePort, '/seed.txt')).text()).toBe('kept\n')

    const names = [one, two, elsewhere].map(({ name }) => name)
    expect(new Set(names).size).toBe(3)

    expect((await cli(root, 'reset', 'store', '--test')).code).toBe(0)
    expect((await get(cachePort, '/health.txt')).status).toBe(200)
    await expect(one.stopService('cache')).rejects.toThrow('shared')
  })

  it('makes a lane wait for a slot, and frees the slot of a run that was killed', async () => {
    const root = await createWorkspace(STORE)
    writeFileSync(join(root, 'lane-holder.mjs'), LANE_HOLDER)
    const environment = {
      ...process.env,
      DEV_ENV_HOME: mkdtempSync(join(tmpdir(), 'dev-env-home-')),
      DEV_ENV_LANE_SLOTS: '1',
    }
    const lane = (number: number) => {
      const child = spawn(
        process.execPath,
        [join(root, 'lane-holder.mjs'), root, String(number)],
        { env: environment }
      )
      let output = ''
      child.stdout.on('data', (chunk) => (output += chunk))
      child.stderr.on('data', (chunk) => (output += chunk))
      cleanups.unshift(async () => child.kill('SIGKILL'))
      return { child, output: () => output }
    }
    const until = async (read: () => string, text: string) => {
      const deadline = Date.now() + 120_000
      while (!read().includes(text)) {
        if (Date.now() > deadline)
          throw new Error(`never printed ${text}: ${read()}`)
        await sleep(100)
      }
    }

    const first = lane(1)
    await until(first.output, 'started')
    const second = lane(2)
    await until(
      second.output,
      'waits for a lane slot: all 1 lane slots are held by store test'
    )
    expect(second.output()).not.toContain('started')

    first.child.kill('SIGKILL')
    await until(second.output, 'started')
  })

  it('waits for a slot outside the hook timeout, so a file that waits longer than it still passes', async () => {
    const root = await createWorkspace(STORE)
    writeFileSync(join(root, 'lane-holder.mjs'), LANE_HOLDER)
    writeFileSync(join(root, 'waits.spec.mjs'), WAITING_SPEC)
    writeFileSync(join(root, 'vitest.config.mjs'), WAITING_CONFIG)
    const environment = {
      ...process.env,
      DEV_ENV_HOME: mkdtempSync(join(tmpdir(), 'dev-env-home-')),
      DEV_ENV_LANE_SLOTS: '1',
    }
    const output = (child: ReturnType<typeof spawn>) => {
      let text = ''
      child.stdout?.on('data', (chunk) => (text += chunk))
      child.stderr?.on('data', (chunk) => (text += chunk))
      cleanups.unshift(async () => child.kill('SIGKILL'))
      return () => text
    }
    const until = async (read: () => string, text: string) => {
      const deadline = Date.now() + 120_000
      while (!read().includes(text)) {
        if (Date.now() > deadline)
          throw new Error(`never printed ${text}: ${read()}`)
        await sleep(100)
      }
    }

    const holder = spawn(
      process.execPath,
      [join(root, 'lane-holder.mjs'), root, '2'],
      { env: environment }
    )
    await until(output(holder), 'started')

    const run = spawn(process.execPath, [VITEST, 'run'], {
      cwd: root,
      env: environment,
    })
    const runOutput = output(run)
    const exited = new Promise<number | null>((resolve) =>
      run.once('exit', resolve)
    )
    await until(
      runOutput,
      'waits for a lane slot: all 1 lane slots are held by store test-2'
    )
    await sleep(WAITING_HOOK_TIMEOUT_MS + 5_000)
    holder.kill('SIGKILL')

    const code = await exited
    expect(runOutput()).not.toContain('Hook timed out')
    expect(code, runOutput()).toBe(0)
  })

  it('keeps lanes apart, so files running side by side share no data, and resets them all', async () => {
    const root = await createWorkspace(STORE)
    const one = await startTestEnvironment('store', { cwd: root, lane: 1 })
    const two = await startTestEnvironment('store', { cwd: root, lane: 2 })
    const portOne = one.services.store?.port as number
    const portTwo = two.services.store?.port as number
    expect(portTwo).not.toBe(portOne)

    await seedStore(root, await composeProject(root, 'test'), 'lane-one')
    expect((await get(portTwo, '/seed.txt')).status).toBe(404)

    expect((await cli(root, 'reset', 'store', '--test')).code).toBe(0)
    await expect(get(portOne, '/health.txt')).rejects.toThrow()
    await expect(get(portTwo, '/health.txt')).rejects.toThrow()
    expect((await info(root)).environments).toEqual([])
  })

  it('starts a service added to the manifest after the first start', async () => {
    const root = await createWorkspace(STORE)
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    const storePort = await portOf(root, 'store', 'store')

    writeTarget(root, 'store', {
      'compose.yaml': STORE_AND_CACHE_COMPOSE,
      'dev-env.ts': STORE_AND_CACHE_MANIFEST,
    })

    const { environments } = await info(root)
    expect(environments[0]?.services.store?.running).toBe(true)

    const started = await cli(root, 'start', 'store')
    expect(started.stderr).toBe('')
    expect(started.code).toBe(0)

    const cachePort = await portOf(root, 'store', 'cache')
    expect(await portOf(root, 'store', 'store')).toBe(storePort)
    expect(await (await get(cachePort, '/health.txt')).text()).toBe('cache\n')
  })

  it('stops a service removed from the manifest and compose file', async () => {
    const root = await createWorkspace({
      store: {
        'compose.yaml': STORE_AND_CACHE_COMPOSE,
        'dev-env.ts': STORE_AND_CACHE_MANIFEST,
      },
    })
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    const cachePort = await portOf(root, 'store', 'cache')

    writeTarget(root, 'store', STORE.store)

    const started = await cli(root, 'start', 'store')
    expect(started.stderr).toBe('')
    expect(started.code).toBe(0)
    await expect(get(cachePort, '/health.txt')).rejects.toThrow()
  })

  it('runs the setup on every dev start once the store is healthy, and never for a test environment', async () => {
    const root = await createWorkspace({
      store: {
        'compose.yaml': STORE_COMPOSE,
        'dev-env.ts': STORE_WITH_SETUP_MANIFEST,
      },
    })
    const runs = () =>
      readFileSync(join(root, 'apps', 'store', 'setup.txt'), 'utf8')

    expect((await cli(root, 'start', 'store')).code).toBe(0)
    expect(runs()).toBe('ok\n')
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    expect(runs()).toBe('ok\nok\n')

    expect((await cli(root, 'start', 'store', '--test')).code).toBe(0)
    expect(runs()).toBe('ok\nok\n')
  })

  it('runs after starting on every dev start once the processes are ready, and never for a test environment', async () => {
    const root = await createWorkspace({
      web: {
        'dev-env.ts': WEB_WITH_AFTER_START_MANIFEST,
        'server.mjs': WEB_SERVER,
      },
    })
    const runs = () =>
      readFileSync(join(root, 'apps', 'web', 'after-start.txt'), 'utf8')

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(runs()).toBe('web ok\n')
    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(runs()).toBe('web ok\nweb ok\n')

    expect((await cli(root, 'start', 'web', '--test')).code).toBe(0)
    expect(runs()).toBe('web ok\nweb ok\n')
  })

  it('fails the start with the reason when the setup fails', async () => {
    const root = await createWorkspace({
      store: {
        'compose.yaml': STORE_COMPOSE,
        'dev-env.ts': FAILING_SETUP_MANIFEST,
      },
    })

    const started = await cli(root, 'start', 'store')
    expect(started.code).not.toBe(0)
    expect(started.stderr).toContain('Setup of "store" failed: no migrations')
  })

  it('reports a broken compose file instead of calling its services stopped', async () => {
    const root = await createWorkspace(STORE)
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    const project = await composeProject(root)

    writeTarget(root, 'store', { 'compose.yaml': 'services: [broken' })

    const result = await cli(root, 'info')
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(project)
    expect(result.stderr).not.toContain('    at ')

    writeTarget(root, 'store', STORE.store)
  })
})

describe('a Postgres lane', () => {
  const COMPOSE = `services:
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: local-only
    volumes:
      - ./init.sql:/docker-entrypoint-initdb.d/init.sql:ro
    ports:
      - '127.0.0.1:\${POSTGRES_PORT:?allocated by dev-env}:5432'
    healthcheck:
      test: ['CMD', 'pg_isready', '-U', 'postgres', '-h', 'localhost']
      interval: 1s
      timeout: 2s
      retries: 30
`

  // A login, a database setting and an access rule, made once, before any migration.
  const INIT = `CREATE ROLE app_login LOGIN PASSWORD 'local-only';
ALTER DATABASE postgres SET statement_timeout = '7s';
REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;
`

  const DATABASE = {
    database: {
      'compose.yaml': COMPOSE,
      'init.sql': INIT,
      'dev-env.ts': `export default { services: { postgres: { kind: 'compose', engine: 'postgres' } } }\n`,
    },
  }

  const compose = (root: string, project: string, ...args: string[]) =>
    exec(
      'docker',
      [
        'compose',
        '--project-name',
        project,
        '--file',
        join(root, 'apps/database/compose.yaml'),
        ...args,
      ],
      { env: { ...process.env, POSTGRES_PORT: '1' } }
    )

  const sql = async (
    root: string,
    project: string,
    statement: string
  ): Promise<string> =>
    (
      await compose(
        root,
        project,
        'exec',
        '--no-TTY',
        'postgres',
        'psql',
        '--username',
        'postgres',
        '--dbname',
        'postgres',
        '--set',
        'ON_ERROR_STOP=1',
        '--tuples-only',
        '--no-align',
        '--command',
        statement
      )
    ).stdout.trim()

  const containerOf = async (root: string, project: string) =>
    (await compose(root, project, 'ps', '--quiet', 'postgres')).stdout.trim()

  it('starts every file on empty, freshly made databases, keeping the container and what its init script made', async () => {
    const root = await createWorkspace(DATABASE)
    const first = await startTestEnvironment('database', { cwd: root, lane: 1 })
    const container = await containerOf(root, first.name)
    // What one file's migrations and tests leave behind.
    await sql(
      root,
      first.name,
      `CREATE ROLE app_api NOLOGIN;
       CREATE TABLE notes (id serial PRIMARY KEY, body text);
       INSERT INTO notes (body) VALUES ('from the last file');
       GRANT SELECT ON notes TO app_api;
       ALTER DATABASE postgres SET work_mem = '9MB';`
    )
    await sql(root, first.name, 'CREATE DATABASE scratch')

    const next = await startTestEnvironment('database', { cwd: root, lane: 1 })

    expect(next.name).toBe(first.name)
    expect(next.services.postgres?.port).toBe(first.services.postgres?.port)
    expect(await containerOf(root, next.name)).toBe(container)
    expect(await sql(root, next.name, `SELECT to_regclass('notes')`)).toBe('')
    expect(
      await sql(
        root,
        next.name,
        `SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname LIKE 'app\\_%'`
      )
    ).toBe('app_login')
    expect(
      await sql(
        root,
        next.name,
        `SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database WHERE datallowconn`
      )
    ).toBe('postgres,template1')
    expect(
      await sql(
        root,
        next.name,
        `SELECT current_setting('statement_timeout') || ' ' || current_setting('work_mem') || ' ' || has_database_privilege('app_login', 'postgres', 'TEMPORARY')`
      )
    ).toBe('7s 4MB false')
    // A migration that runs again on the emptied database makes what it made the first time.
    await sql(
      root,
      next.name,
      `CREATE ROLE app_api NOLOGIN; CREATE TABLE notes (id serial PRIMARY KEY, body text); INSERT INTO notes (body) VALUES ('again')`
    )
    expect(await sql(root, next.name, `SELECT id FROM notes`)).toBe('1')
  })

  it('makes the container again once what it was made from changes', async () => {
    const root = await createWorkspace(DATABASE)
    const first = await startTestEnvironment('database', { cwd: root, lane: 1 })
    const container = await containerOf(root, first.name)

    writeFileSync(
      join(root, 'apps/database/init.sql'),
      `${INIT}CREATE ROLE app_reader NOLOGIN;\n`
    )
    const next = await startTestEnvironment('database', { cwd: root, lane: 1 })

    expect(await containerOf(root, next.name)).not.toBe(container)
    expect(
      await sql(
        root,
        next.name,
        `SELECT count(*) FROM pg_roles WHERE rolname = 'app_reader'`
      )
    ).toBe('1')
  })
})

describe('process services', () => {
  it('starts on its allocated port, reuses a live process, and stops it', async () => {
    const root = await createWorkspace(WEB)

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    const port = await portOf(root, 'web', 'web')
    expect(await (await get(port, '/')).text()).toBe('web ok')

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(await portOf(root, 'web', 'web')).toBe(port)

    expect((await cli(root, 'stop', 'web')).code).toBe(0)
    await expect(get(port, '/')).rejects.toThrow()
    const { environments } = await info(root)
    expect(environments[0]?.services.web?.running).toBe(false)
  })

  it('keeps its own data across stop and loses it on reset', async () => {
    const root = await createWorkspace({
      web: { 'dev-env.ts': COUNTING_MANIFEST, 'server.mjs': COUNTING_SERVER },
    })

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    const port = await portOf(root, 'web', 'web')
    expect(await (await get(port, '/')).text()).toBe('1')

    expect((await cli(root, 'stop', 'web')).code).toBe(0)
    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(await (await get(port, '/')).text()).toBe('2')

    expect((await cli(root, 'reset', 'web')).code).toBe(0)
    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(
      await (await get(await portOf(root, 'web', 'web'), '/')).text()
    ).toBe('1')
  })

  it('lets a test stop one process and bring it back on its port', async () => {
    const root = await createWorkspace(WEB)
    const environment = await startTestEnvironment('web', { cwd: root })
    const port = environment.services.web?.port as number

    await environment.stopService('web')
    await expect(get(port, '/')).rejects.toThrow()

    await environment.startService('web')
    expect(await (await get(port, '/')).text()).toBe('web ok')
    await environment.stop()
  })

  it('stops a server left behind when the process that started it dies', async () => {
    const root = await createWorkspace({
      web: { 'dev-env.ts': SHELL_WRAPPED_MANIFEST, 'server.mjs': WEB_SERVER },
    })
    expect((await cli(root, 'start', 'web')).code).toBe(0)
    const port = await portOf(root, 'web', 'web')

    await killLeader(root)
    expect((await get(port, '/')).status).toBe(200)
    const { environments } = await info(root)
    expect(environments[0]?.services.web?.running).toBe(true)

    expect((await cli(root, 'stop', 'web')).code).toBe(0)
    await expect(get(port, '/')).rejects.toThrow()
  })

  it('replaces a server left behind on the next start, keeping its port', async () => {
    const root = await createWorkspace({
      web: { 'dev-env.ts': SHELL_WRAPPED_MANIFEST, 'server.mjs': WEB_SERVER },
    })
    expect((await cli(root, 'start', 'web')).code).toBe(0)
    const port = await portOf(root, 'web', 'web')
    const killed = await killLeader(root)

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(await portOf(root, 'web', 'web')).toBe(port)
    expect((await get(port, '/')).status).toBe(200)

    await killLeader(root).then((restarted) =>
      expect(restarted).not.toBe(killed)
    )
    expect((await cli(root, 'stop', 'web')).code).toBe(0)
    await expect(get(port, '/')).rejects.toThrow()
  })

  it('skips a port something else is listening on, and never stops it', async () => {
    const root = await createWorkspace(WEB)
    expect((await cli(root, 'start', 'web')).code).toBe(0)
    const port = await portOf(root, 'web', 'web')
    expect((await cli(root, 'stop', 'web')).code).toBe(0)

    const squatter = createServer((_, response) => response.end('squatter'))
    await new Promise<void>((resolve) =>
      squatter.listen(port, '127.0.0.1', resolve)
    )
    cleanups.push(() => new Promise((resolve) => squatter.close(resolve)))

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    const nextPort = await portOf(root, 'web', 'web')
    expect(nextPort).not.toBe(port)
    expect(await (await get(nextPort, '/')).text()).toBe('web ok')
    expect((await cli(root, 'stop', 'web')).code).toBe(0)
    expect(await (await get(port, '/')).text()).toBe('squatter')
  })

  it('fails naming the service, with its log, when it exits before ready', async () => {
    const root = await createWorkspace({
      crash: { 'dev-env.ts': CRASH_MANIFEST },
    })

    const result = await cli(root, 'start', 'crash')

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Service "web" exited before it was ready')
    expect(result.stderr).toContain('boom')
  })
})

describe('worker services', () => {
  // Wrangler is the repository's own dependency, which a target resolves from its directory.
  const WRANGLER = fileURLToPath(
    new URL('../node_modules/wrangler', import.meta.url)
  )

  const withWrangler = (root: string, target: string): string => {
    const modules = join(root, 'apps', target, 'node_modules')
    mkdirSync(modules)
    symlinkSync(WRANGLER, join(modules, 'wrangler'))
    return root
  }

  const createEdge = async (): Promise<string> =>
    withWrangler(await createWorkspace({ ...STORE, ...EDGE }), 'edge')

  const storedJob = async (port: number, id: string): Promise<string> => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const stored = await (await get(port, `/stored?id=${id}`)).text()
      if (stored !== 'null') return stored
      await sleep(500)
    }
    return 'never delivered'
  }

  it('delivers a queue message from one Worker to another, binds the checkout database and secrets, and reads nothing from the shell', async () => {
    process.env.LEAKED_SECRET = 'from-the-shell'
    const root = await createEdge()
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    const database = `127.0.0.1:${await portOf(root, 'store', 'store')}`

    const started = await cli(root, 'start', 'edge')
    expect(started.code, started.stderr).toBe(0)
    const port = await portOf(root, 'edge', 'edge')

    expect(await (await get(port, '/')).text()).toBe('producer undefined')
    expect(await (await get(port, '/send?id=1')).text()).toBe('queued')
    expect(await storedJob(port, '1')).toBe(
      `${database}|local-secret|undefined`
    )

    const { environments } = await info(root)
    expect(
      environments.find(({ target }) => target === 'edge')?.services.edge
        ?.running
    ).toBe(true)
  })

  it('keeps what the Workers persisted across stop and loses it on reset', async () => {
    const root = await createEdge()
    expect((await cli(root, 'start', 'store', 'edge')).code).toBe(0)
    const port = await portOf(root, 'edge', 'edge')
    await get(port, '/send?id=2')
    expect(await storedJob(port, '2')).toContain('local-secret')

    expect((await cli(root, 'stop', 'edge')).code).toBe(0)
    await expect(get(port, '/')).rejects.toThrow()
    expect((await cli(root, 'start', 'edge')).code).toBe(0)
    expect(await portOf(root, 'edge', 'edge')).toBe(port)
    expect(await (await get(port, '/stored?id=2')).text()).toContain(
      'local-secret'
    )

    expect((await cli(root, 'reset', 'edge')).code).toBe(0)
    expect((await cli(root, 'start', 'edge')).code).toBe(0)
    expect(
      await (
        await get(await portOf(root, 'edge', 'edge'), '/stored?id=2')
      ).text()
    ).toBe('null')
  })

  it('answers another device on the network only while started with --lan', async () => {
    const root = await createEdge()
    expect((await cli(root, 'start', 'store')).code).toBe(0)
    const servicesOf = async (target: string) =>
      (await info(root)).environments.find(
        (environment) => environment.target === target
      )?.services ?? {}

    const exposed = await cli(root, 'start', 'edge', '--lan')
    expect(exposed.code, exposed.stderr).toBe(0)
    const { port, lanUrl = '' } = (await servicesOf('edge')).edge ?? {}
    expect(lanUrl).toMatch(new RegExp(`^http://[\\d.]+:${port}$`))
    expect(lanUrl).not.toContain('127.0.0.1')
    expect(exposed.stdout).toContain(lanUrl)
    expect(await (await fetch(`${lanUrl}/`)).text()).toBe('producer undefined')
    // The database stays on loopback: nothing on the network has a reason to reach it.
    expect((await servicesOf('store')).store?.lanUrl).toBeUndefined()

    expect((await cli(root, 'start', 'edge')).code).toBe(0)
    const edge = (await servicesOf('edge')).edge
    expect(edge?.port).toBe(port)
    expect(edge?.lanUrl).toBeUndefined()
    expect(await (await get(port ?? 0, '/')).text()).toBe('producer undefined')
    await expect(fetch(`${lanUrl}/`)).rejects.toThrow()
  })

  it("binds each lane's Workers only to that lane's Workers of the same name", async () => {
    const root = withWrangler(await createWorkspace(PAIR), 'pair')

    const one = await startTestEnvironment('pair', { cwd: root, lane: 1 })
    const two = await startTestEnvironment('pair', { cwd: root, lane: 2 })

    expect(await (await get(one.services.front?.port ?? 0, '/')).text()).toBe(
      `${one.name} reached ${one.name}`
    )
    expect(await (await get(two.services.front?.port ?? 0, '/')).text()).toBe(
      `${two.name} reached ${two.name}`
    )
  })

  it("runs a Cron Trigger fired in one lane in that lane's Worker", async () => {
    const root = withWrangler(await createWorkspace(PAIR), 'pair')
    const one = await startTestEnvironment('pair', { cwd: root, lane: 1 })
    const two = await startTestEnvironment('pair', { cwd: root, lane: 2 })
    const backOne = one.services.back?.port ?? 0
    const backTwo = two.services.back?.port ?? 0
    // The local explorer finds the Worker it dispatches to by name in the registry.
    const fire = async (port: number) => {
      const fired = await fetch(
        `http://127.0.0.1:${port}/cdn-cgi/local/explorer/api/local/scheduled?worker=back`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cron: '0 * * * *' }),
        }
      )
      expect(fired.status, await fired.clone().text()).toBe(200)
    }

    // One name in a shared registry belongs to one lane, so one of these would go astray.
    await fire(backOne)
    expect(await (await get(backOne, '/ran')).text()).toBe(one.name)
    expect(await (await get(backTwo, '/ran')).text()).toBe('null')
    await fire(backTwo)
    expect(await (await get(backTwo, '/ran')).text()).toBe(two.name)
  })

  it('refuses to start while the database it is bound to is not running', async () => {
    const root = await createEdge()

    const result = await cli(root, 'start', 'edge')

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'Service "store" of target "store" is not running'
    )
  })
})

describe('a manifest', () => {
  it('imports TypeScript of its own, without extensions and through its tsconfig paths', async () => {
    const root = await createWorkspace({
      typed: {
        'dev-env.ts': TYPED_MANIFEST,
        'command.ts': TYPED_COMMAND,
        'tsconfig.json': TYPED_TSCONFIG,
        'server.mjs': WEB_SERVER,
      },
    })

    const result = await cli(root, 'start', 'typed')
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(
      await (await get(await portOf(root, 'typed', 'web'), '/')).text()
    ).toBe('web ok')
  })

  it('is found in a workspace that pnpm-workspace.yaml declares at any depth', async () => {
    const root = await createWorkspace({})
    rmSync(join(root, 'package.json'))
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      "packages:\n  - 'services/**'\n"
    )
    const directory = join(root, 'services', 'billing', 'web')
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: 'billing-web', private: true, type: 'module' })
    )
    writeFileSync(join(directory, 'dev-env.ts'), WEB_MANIFEST)
    writeFileSync(join(directory, 'server.mjs'), WEB_SERVER)
    cleanups.unshift(() => cli(root, 'reset', 'web'))

    expect((await cli(root, 'start', 'web')).code).toBe(0)
    expect(
      await (await get(await portOf(root, 'web', 'web'), '/')).text()
    ).toBe('web ok')
  })
})

describe('affected specs of a target and its consumers', () => {
  // Each consumer's script records the files it was given and exits with its own code.
  const consumer = (root: string, name: string, exitCode: number) => {
    writeTarget(root, name, {
      'record.mjs': `import { writeFileSync } from 'node:fs'
writeFileSync('ran.txt', process.argv.slice(2).join('\\n'))
process.exit(${exitCode})
`,
      'subject.ts': 'export const subject = 1\n',
      'other.ts': 'export const other = 1\n',
      'subject.integration.spec.ts': "import { subject } from './subject'\n",
      'other.integration.spec.ts': "import { other } from './other'\n",
    })
    writeFileSync(
      join(root, 'apps', name, 'package.json'),
      JSON.stringify({
        name,
        private: true,
        type: 'module',
        scripts: { 'tests:integration': 'node record.mjs' },
      })
    )
  }

  const createConsumers = async (): Promise<string> => {
    const root = await createWorkspace({
      db: {
        'dev-env.ts': `export default { services: {}, consumers: { a: {}, b: {} } }\n`,
      },
    })
    consumer(root, 'a', 1)
    consumer(root, 'b', 0)
    await git(root, 'add', '.')
    await git(
      root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'baseline'
    )
    return root
  }

  const touch = (root: string, ...files: string[]) => {
    for (const file of files)
      writeFileSync(join(root, 'apps', file), 'export const changed = 2\n')
  }

  const ranIn = (root: string, name: string): string | undefined => {
    try {
      return readFileSync(join(root, 'apps', name, 'ran.txt'), 'utf8')
    } catch {
      return undefined
    }
  }

  it('lists each consumer with the specs its changes choose', async () => {
    const root = await createConsumers()
    touch(root, 'a/subject.ts')

    const result = await cli(root, 'affected', 'db', '--base', 'HEAD', '--list')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('db: 1 paths changed')
    expect(result.stdout).toMatch(
      /a, in apps\/a:\n[^]*subject\.integration\.spec\.ts/
    )
    expect(result.stdout).toMatch(/b, in apps\/b:\nNo change reaches/)
    expect(result.stdout).not.toContain('other.integration.spec.ts')
    expect(ranIn(root, 'a')).toBeUndefined()
  })

  it('runs only the affected package with only the files its change chose', async () => {
    const root = await createConsumers()
    touch(root, 'b/other.ts')

    const result = await cli(root, 'affected', 'db', '--base', 'HEAD')

    expect(result.code).toBe(0)
    expect(ranIn(root, 'b')).toBe('other.integration.spec.ts')
    expect(ranIn(root, 'a')).toBeUndefined()
  })

  it('runs every group after one fails, and exits with the failure', async () => {
    const root = await createConsumers()
    touch(root, 'a/subject.ts', 'b/subject.ts')

    const result = await cli(root, 'affected', 'db', '--base', 'HEAD')

    expect(result.code).toBe(1)
    expect(ranIn(root, 'a')).toBe('subject.integration.spec.ts')
    expect(ranIn(root, 'b')).toBe('subject.integration.spec.ts')
    expect(result.stdout).toContain('Exit codes: db not run, a 1, b 0.')
  })
})
