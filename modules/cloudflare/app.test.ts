import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { execSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { backInstance, deployInstance, liveInstance } from '../../../../src/engine/app'
import { cloudflareModule } from './index'

/**
 * `zbc deploy`, `zbc live` and `zbc back` on the cloudflare module, through the engine: a
 * stand-in `wrangler` that records what it was handed, and a stand-in for the
 * Cloudflare API that holds the deployments and versions of one Worker.
 */

const STUB_WRANGLER = `#!/bin/sh
printf 'argv=%s\\n' "$*" >> "$STUB_LOG"
if [ "$1" = "deploy" ]; then
  case "$*" in
    *--help*)
      printf '      --var\\n'
      [ -n "$STUB_NO_TAG" ] || printf '      --tag  A tag\\n      --message  A message\\n'
      exit 0 ;;
  esac
  printf 'Deployed my-worker triggers\\nhttps://my-worker.workers.dev\\n'
  exit 0
fi
if [ "$1" = "versions" ]; then
  if [ -n "$STUB_UPLOAD_FAIL" ]; then printf 'Error: the upload was rejected\\n' >&2; exit 1; fi
  printf '{"type":"wrangler-session","version":1}\\n{"type":"version-upload","version_id":"v-new"}\\n' > "$WRANGLER_OUTPUT_FILE_PATH"
fi
exit 0
`

interface Deployment {
  created_on: string
  annotations?: Record<string, string>
  versions: Array<{ version_id: string; percentage: number }>
}

const COMMIT = (digit: string) => digit.repeat(40)

const version = (tag: string | undefined, over: Record<string, unknown> = {}) => ({
  annotations: tag ? { 'workers/tag': tag } : {},
  resources: {
    bindings: [
      { type: 'plain_text', name: 'GREETING', text: 'hello-value' },
      { type: 'plain_text', name: 'COMMIT', text: tag ?? '' },
      { type: 'secret_text', name: 'API_KEY' },
      { type: 'd1', name: 'DB', id: 'database-1' },
    ],
    script_runtime: { compatibility_date: '2026-01-01', compatibility_flags: ['nodejs_compat'] },
    ...over,
  },
})

const deployment = (id: string, at: string, message?: string): Deployment => ({
  created_on: at,
  annotations: message ? { 'workers/message': message } : {},
  versions: [{ version_id: id, percentage: 100 }],
})

let cloud: {
  deployments: Deployment[]
  versions: Record<string, ReturnType<typeof version>>
  crons: string[]
  requests: string[]
  posted: unknown[]
  switchFails?: boolean
  /** Cloudflare's error code for a refused switch. */
  switchRefused?: number
  /** Runs before each read of the deployments, with how many came before. */
  onDeployments?: (count: number) => void
}

const roots: string[] = []
const realFetch = globalThis.fetch
const savedEnv = { ...process.env }
let printed: ReturnType<typeof spyOn>

const answer = (result: unknown, status = 200) =>
  new Response(JSON.stringify({ success: status === 200, result, errors: [] }), { status })

beforeEach(() => {
  cloud = {
    deployments: [deployment('v-old', '2026-01-01T00:00:00Z', 'zbc apply')],
    versions: { 'v-old': version(COMMIT('a')) },
    crons: ['0 * * * *'],
    requests: [],
    posted: [],
  }
  let reads = 0
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    cloud.requests.push(`${method} ${url.replace(/^.*\/accounts\/acct-1/, '')}`)
    if (url.startsWith('https://app.example.com/health')) {
      const id = cloud.deployments[0]!.versions[0]!.version_id
      return new Response(cloud.versions[id]!.annotations['workers/tag'])
    }
    if (url.endsWith('/deployments') && method === 'POST') {
      if (cloud.switchFails) return answer(null, 500)
      if (cloud.switchRefused) {
        const errors = [{ code: cloud.switchRefused, message: 'a secret changed' }]
        return new Response(JSON.stringify({ success: false, errors }), { status: 400 })
      }
      const body = JSON.parse(String(init!.body))
      cloud.posted.push(body)
      cloud.deployments.unshift({
        created_on: '2026-02-02T00:00:00Z',
        annotations: body.annotations,
        versions: body.versions,
      })
      return answer({})
    }
    if (url.endsWith('/deployments')) {
      cloud.onDeployments?.(reads++)
      return answer({ deployments: cloud.deployments.slice(0, 10) })
    }
    const id = url.match(/\/versions\/([^/]+)$/)?.[1]
    if (id) return answer(cloud.versions[id])
    if (url.endsWith('/schedules')) {
      return answer({ schedules: cloud.crons.map((cron) => ({ cron })) })
    }
    return answer(null, 404)
  }) as typeof fetch
  process.env.CLOUDFLARE_API_TOKEN = 'the-token'
  delete process.env.GITHUB_SHA
  printed = spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  printed.mockRestore()
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key]
  }
  Object.assign(process.env, savedEnv)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

const BASE = {
  workdir: '.',
  accountId: 'acct-1',
  workerVars: [{ name: 'GREETING', value: 'hello-value' }],
  workerSecrets: ['API_KEY'],
  bindings: [{ type: 'd1_databases', binding: 'DB', field: 'database_id', value: 'database-1' }],
  deployIdVar: 'COMMIT',
  routes: ['app.example.com/*'],
}

/** A committed checkout with one instance, `web`, and a secrets file nothing can open. */
function project(config: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-app-'))
  roots.push(root)
  const bin = path.join(root, 'node_modules', '.bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'wrangler'), STUB_WRANGLER, { mode: 0o755 })
  fs.writeFileSync(
    path.join(root, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'my-worker',
      triggers: { crons: ['0 * * * *'] },
      d1_databases: [{ binding: 'DB', database_id: 'placeholder' }],
    }),
  )
  const envDir = path.join(root, 'environments', 'production')
  fs.mkdirSync(envDir, { recursive: true })
  fs.writeFileSync(path.join(envDir, 'secrets.yaml'), 'not: [a file anything can open')
  const module = JSON.stringify(path.join(import.meta.dir, 'index.ts'))
  fs.writeFileSync(
    path.join(envDir, 'web.ts'),
    `import { cloudflareModule } from ${module}
     import * as fs from 'node:fs'
     import { fakeModule } from ${JSON.stringify(path.join(import.meta.dir, '../../../../src/engine/fixtures.ts'))}
     const other = fakeModule('other', {
       apply: async () => { fs.writeFileSync(${JSON.stringify(path.join(root, 'applied'))}, ''); return {} },
     }).instance({ name: 'other', config: {} })
     export default cloudflareModule.instance({
       name: 'web', imports: [other], config: ${JSON.stringify({ ...BASE, ...config })},
     })`,
  )
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\ncalls.log\nbuild.env\napplied\n')
  const git = 'git -c user.name=t -c user.email=t@example.com'
  execSync(`git init -q && git add -A && ${git} commit -qm one`, { cwd: root })
  const head = execSync('git rev-parse HEAD', { cwd: root }).toString().trim()
  const log = path.join(root, 'calls.log')
  process.env.STUB_LOG = log
  const target = { env: 'production', app: 'web' }
  return {
    root,
    head,
    calls: () =>
      fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
    deploy: (options?: { built?: boolean }) => deployInstance(root, envDir, target, options),
    back: (from?: string) => backInstance(root, envDir, target, { from }),
    live: () => liveInstance(root, envDir, target),
  }
}

/** The version the upload is to make: the same as the live one, on this commit. */
const next = (head: string, over: Record<string, unknown> = {}) => {
  cloud.versions['v-new'] = version(head, over)
}

const failure = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
  } catch (err) {
    return (err as Error).message
  }
  throw new Error('it did not stop')
}

describe('zbc deploy', () => {
  test('uploads with the commit, compares, switches with one POST and writes nothing else', async () => {
    const p = project({
      deployCheck: { path: '/health', origin: 'https://app.example.com', intervalMs: 1 },
    })
    next(p.head)

    expect(await p.deploy()).toBe(`Commit ${p.head.slice(0, 12)} is now live in my-worker.`)

    expect(p.calls()).toHaveLength(1)
    const upload = p.calls()[0]!
    expect(upload).toStartWith('argv=versions upload')
    expect(upload).toContain(`--var COMMIT:${p.head}`)
    expect(upload).toContain(`--tag ${p.head} --message zbc deploy`)
    expect(upload).not.toContain('--route')
    expect(cloud.requests.filter((r) => !r.startsWith('GET '))).toEqual([
      'POST /workers/scripts/my-worker/deployments',
    ])
    expect(cloud.posted).toEqual([
      {
        strategy: 'percentage',
        versions: [{ version_id: 'v-new', percentage: 100 }],
        annotations: { 'workers/message': `zbc deploy ${p.head.slice(0, 12)}` },
      },
    ])
    // It opened no secrets file and applied no import.
    expect(fs.existsSync(path.join(p.root, 'applied'))).toBe(false)
    expect(fs.readdirSync(p.root)).not.toContain('wrangler.zbc-generated.json')
  })

  test.each([
    [{ workerVars: ['PLAIN'] }, 'comes from secrets.yaml'],
    [{ workerVars: [{ name: 'A', from: 'other', output: 'x' }] }, 'comes from the import "other"'],
    [
      {
        bindings: [
          { type: 'd1_databases', binding: 'DB', field: 'database_id', from: 'other', output: 'x' },
        ],
      },
      'comes from the import "other"',
    ],
    [
      { deployCheck: { path: '/health', headers: { authorization: { secret: 'S' } } } },
      'comes from secrets.yaml',
    ],
  ])('refuses %p before anything runs', async (config, said) => {
    const p = project(config)
    const message = await failure(p.deploy())
    expect(message).toContain(said)
    expect(message).toContain('zbc apply production web')
    expect(p.calls()).toEqual([])
    expect(fs.existsSync(path.join(p.root, 'applied'))).toBe(false)
  })

  test('the build sees none of the keys', async () => {
    const p = project({ build: { command: 'env > build.env' } })
    next(p.head)
    const keys = [
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'ZBC_KEY_BROKER_TOKEN',
      'SOPS_AGE_KEY',
      'SOPS_AGE_KEY_FILE',
    ]
    for (const key of keys) process.env[key] = 'held-back'

    await p.deploy()

    const seen = fs.readFileSync(path.join(p.root, 'build.env'), 'utf8')
    for (const key of ['CLOUDFLARE_API_TOKEN', ...keys]) expect(seen).not.toContain(`${key}=`)
    expect(seen).toContain('CLOUDFLARE_ACCOUNT_ID=acct-1')
  })

  test('a build, an upload or a switch that fails leaves what was live, and says so', async () => {
    const build = project({ build: { command: 'exit 1' } })
    expect(await failure(build.deploy())).toContain('what was live still is')
    expect(build.calls()).toEqual([])

    const upload = project()
    process.env.STUB_UPLOAD_FAIL = '1'
    expect(await failure(upload.deploy())).toContain('what was live still is')
    delete process.env.STUB_UPLOAD_FAIL
    expect(cloud.posted).toEqual([])

    const switching = project()
    next(switching.head)
    cloud.switchFails = true
    const message = await failure(switching.deploy())
    expect(message).toContain('failed')
    expect(message).toContain(`commit ${COMMIT('a').slice(0, 12)} is live`)
    expect(cloud.deployments).toHaveLength(1)
  })

  const bindings = version('x').resources.bindings
  const runtime = version('x').resources.script_runtime
  test.each([
    [
      'a new binding',
      {
        bindings: [...bindings, { type: 'kv_namespace', name: 'CACHE', namespace_id: 'ns-secret' }],
      },
      'binding CACHE is new',
    ],
    [
      'a missing one',
      { bindings: bindings.filter((b) => b.name !== 'DB') },
      'binding DB is missing',
    ],
    [
      'a changed plain var',
      {
        bindings: bindings.map((b) => (b.name === 'GREETING' ? { ...b, text: 'other-value' } : b)),
      },
      'var GREETING is different',
    ],
    [
      'a secret that is not there',
      { bindings: bindings.filter((b) => b.name !== 'API_KEY') },
      'secret API_KEY is missing',
    ],
    [
      'another compatibility date',
      { script_runtime: { ...runtime, compatibility_date: '2026-09-09' } },
      'the compatibility date is different',
    ],
  ])('%s stops it before the switch, named, with no value', async (_name, over, said) => {
    const p = project()
    next(p.head, over)
    const message = await failure(p.deploy())
    expect(message).toContain(said)
    expect(message).toContain('zbc apply production web')
    expect(message).not.toMatch(/hello-value|other-value|ns-secret|database-1|2026-09-09/)
    expect(cloud.posted).toEqual([])
  })

  /** Commits `assets` in the wrangler config, with a file to serve. */
  const serves = (root: string, assets: Record<string, unknown>): string => {
    const file = path.join(root, 'wrangler.jsonc')
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    config.assets = { directory: './out', ...assets }
    fs.writeFileSync(file, JSON.stringify(config))
    fs.mkdirSync(path.join(root, 'out'), { recursive: true })
    fs.writeFileSync(path.join(root, 'out', 'index.html'), JSON.stringify(assets))
    const git = 'git -c user.name=t -c user.email=t@example.com'
    execSync(`git add -A && ${git} commit -qm assets --allow-empty`, { cwd: root })
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim()
  }
  /** `zbc apply`, and what it wrote down with the version, made the live one's. */
  const applied = async (p: ReturnType<typeof project>) => {
    const config = cloudflareModule.configSchema.parse({ workdir: '.', accountId: 'acct-1' })
    process.env.CLOUDFLARE_API_TOKEN = 'the-token'
    await cloudflareModule.apply(config, {
      secrets: { CLOUDFLARE_API_TOKEN: 't' },
      imports: {},
      projectRoot: p.root,
    })
    const message = p.calls().at(-1)!.split('--message ')[1]!
    cloud.versions['v-old']!.annotations['workers/message'] = message
  }

  test('a way of serving files that was not applied stops it, named', async () => {
    const p = project()
    serves(p.root, { not_found_handling: '404-page', html_handling: 'none' })
    await applied(p)
    next(serves(p.root, { not_found_handling: 'single-page-application', html_handling: 'none' }))

    const message = await failure(p.deploy())

    expect(message).toContain('the assets option not_found_handling is different')
    expect(message).toContain('zbc apply production web')
    expect(message).not.toMatch(/html_handling|single-page|404-page/)
    expect(cloud.posted).toEqual([])
  })

  test('an option that is new, and one that is gone, stop it too', async () => {
    const p = project()
    serves(p.root, { html_handling: 'none' })
    await applied(p)
    next(serves(p.root, { run_worker_first: ['/api/*'] }))

    const message = await failure(p.deploy())

    expect(message).toContain('the assets option html_handling is different')
    expect(message).toContain('the assets option run_worker_first is different')
    expect(cloud.posted).toEqual([])
  })

  test('other files alone go live, and the next deploy still has something to compare', async () => {
    const p = project()
    serves(p.root, { not_found_handling: '404-page' })
    await applied(p)
    const head = serves(p.root, { not_found_handling: '404-page' })
    fs.writeFileSync(path.join(p.root, 'out', 'more.html'), 'more')
    next(head)

    expect(await p.deploy()).toContain('is now live')

    const uploaded = p.calls().at(-1)!.split('--message ')[1]!
    const before = cloud.versions['v-old']!.annotations['workers/message']!
    expect(uploaded.split('[')[1]).toBe(before.split('[')[1])
    expect(printed.mock.calls.flat().join('\n')).not.toContain('cannot tell')
  })

  test('where nothing is written down it says it cannot tell, and goes on', async () => {
    const p = project()
    next(serves(p.root, { not_found_handling: '404-page' }))

    expect(await p.deploy()).toContain('is now live')

    expect(printed.mock.calls.flat().join('\n')).toContain('cannot tell whether the assets options')
  })

  test('a secret the instance newly names, and a changed cron, stop it too', async () => {
    const secret = project({ workerSecrets: ['API_KEY', 'NEW_ONE'] })
    next(secret.head)
    expect(await failure(secret.deploy())).toContain('secret NEW_ONE is not there')

    const cron = project()
    next(cron.head)
    cloud.crons = ['5 * * * *']
    expect(await failure(cron.deploy())).toContain('the crons are different')
    expect(cloud.posted).toEqual([])
  })

  test('a declared bucket the live version lacks stops it before wrangler could create it', async () => {
    const p = project()
    const file = path.join(p.root, 'wrangler.jsonc')
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    config.r2_buckets = [{ binding: 'FILES', bucket_name: 'not-there-yet' }]
    fs.writeFileSync(file, JSON.stringify(config))
    execSync('git -c user.name=t -c user.email=t@example.com commit -qam two', { cwd: p.root })
    const message = await failure(p.deploy())
    expect(message).toContain('binding FILES is new')
    expect(message).not.toContain('not-there-yet')
    expect(p.calls()).toEqual([])
  })

  test('the commit that is live already builds and uploads nothing', async () => {
    const p = project({ build: { command: 'env > build.env' } })
    cloud.versions['v-old'] = version(p.head)
    expect(await p.deploy()).toContain('already live')
    expect(p.calls()).toEqual([])
    expect(fs.existsSync(path.join(p.root, 'build.env'))).toBe(false)
  })

  test('something else going live before the switch stops it', async () => {
    const p = project()
    next(p.head)
    cloud.versions['v-other'] = version(COMMIT('c'))
    cloud.onDeployments = (count) => {
      if (count === 1) cloud.deployments.unshift(deployment('v-other', '2026-01-05T00:00:00Z'))
    }
    expect(await failure(p.deploy())).toContain('changed while this ran')
    expect(cloud.posted).toEqual([])
  })

  test('two versions live at once stop it', async () => {
    const p = project()
    cloud.deployments[0]!.versions = [
      { version_id: 'v-old', percentage: 50 },
      { version_id: 'v-new', percentage: 50 },
    ]
    expect(await failure(p.deploy())).toContain('Two versions')
    expect(p.calls()).toEqual([])
  })
})

describe('zbc live', () => {
  test('is right after a deploy, and after an apply before it', async () => {
    const p = project()
    next(p.head)
    await p.deploy()

    const after = await p.live()

    expect(after.live).toEqual([
      {
        version: 'v-new',
        commit: p.head,
        dirty: false,
        since: '2026-02-02T00:00:00Z',
        by: 'zbc deploy',
      },
    ])
    expect(after.before).toEqual({
      version: 'v-old',
      commit: COMMIT('a'),
      dirty: false,
      since: '2026-01-01T00:00:00Z',
      by: 'zbc apply',
    })
    expect(after.summary).toContain(p.head.slice(0, 12))
  })

  test('says a version with no commit has none', async () => {
    const p = project()
    cloud.versions['v-old'] = version(undefined)
    const got = await p.live()
    expect(got.live[0]).toMatchObject({ commit: null, by: 'zbc apply' })
    expect(got.before).toBeNull()
    expect(got.summary).toContain('no commit written down')
  })

  test('after an older version was switched to again, the one before is the one before it first went live', async () => {
    const p = project()
    cloud.versions = { x: version(COMMIT('1')), a: version(COMMIT('2')), b: version(COMMIT('3')) }
    cloud.deployments = [
      deployment('a', '2026-01-04T00:00:00Z'),
      deployment('b', '2026-01-03T00:00:00Z', 'zbc deploy 3'),
      deployment('a', '2026-01-02T00:00:00Z', 'zbc deploy 2'),
      deployment('x', '2026-01-01T00:00:00Z', 'zbc apply'),
    ]
    const got = await p.live()
    expect(got.live[0]).toMatchObject({ version: 'a', since: '2026-01-04T00:00:00Z', by: null })
    expect(got.before).toMatchObject({ version: 'x', by: 'zbc apply' })
    expect(cloud.requests.every((r) => r.startsWith('GET '))).toBe(true)
  })
})

describe('zbc back', () => {
  /** `b` is live and `a` was before it; the two are tied to the same things. */
  const two = (over: Record<string, unknown> = {}) => {
    cloud.versions = {
      a: version(COMMIT('a'), over),
      b: version(COMMIT('b')),
    }
    cloud.deployments = [
      deployment('b', '2026-01-02T00:00:00Z', 'zbc deploy b'),
      deployment('a', '2026-01-01T00:00:00Z', 'zbc apply'),
    ]
  }
  const liveNow = () => cloud.deployments[0]!.versions[0]!.version_id

  test('switches to the one before with one POST and no build or upload', async () => {
    const p = project({ build: { command: 'env > build.env' } })
    two()

    expect(await p.back()).toBe(
      'my-worker is back on commit aaaaaaaaaaaa, in place of commit bbbbbbbbbbbb.',
    )

    expect(cloud.posted).toEqual([
      {
        strategy: 'percentage',
        versions: [{ version_id: 'a', percentage: 100 }],
        annotations: { 'workers/message': 'zbc back aaaaaaaaaaaa' },
      },
    ])
    expect(cloud.requests.filter((r) => !r.startsWith('GET '))).toHaveLength(1)
    expect(p.calls()).toEqual([])
    expect(fs.existsSync(path.join(p.root, 'build.env'))).toBe(false)
    expect((await p.live()).live[0]).toMatchObject({ version: 'a', by: 'zbc back' })
  })

  test('pressed twice does not bring back the one that was left', async () => {
    const p = project()
    two()
    await p.back()
    expect(await failure(p.back())).toContain('no version of my-worker from before')
    expect(liveNow()).toBe('a')

    // Also when the first time of the live one has fallen off the list.
    cloud.deployments = cloud.deployments.slice(0, 2)
    expect(await failure(p.back())).toContain('no version of my-worker from before')
    expect(cloud.posted).toHaveLength(1)
  })

  test('--from goes back only while that commit is what is live', async () => {
    const p = project()
    two()

    expect(await p.back(COMMIT('c'))).toBe(
      'Nothing was switched: commit cccccccccccc is not what is live in my-worker, commit bbbbbbbbbbbb is.',
    )
    expect(cloud.posted).toEqual([])

    await p.back(COMMIT('b'))
    expect(liveNow()).toBe('a')
  })

  test('another tie, a refusal by Cloudflare and nothing earlier each change nothing', async () => {
    const p = project()
    two({ bindings: version('x').resources.bindings.filter((b) => b.name !== 'DB') })
    const tied = await failure(p.back())
    expect(tied).toContain('binding DB is missing')
    expect(tied).not.toContain('database-1')

    two()
    cloud.switchRefused = 10220
    expect(await failure(p.back())).toContain('a secret of my-worker changed since')

    cloud.deployments = [deployment('b', '2026-01-02T00:00:00Z')]
    expect(await failure(p.back())).toContain('from before the live one is listed')
    cloud.deployments = []
    expect(await failure(p.back())).toContain('nothing to go back from')

    expect(cloud.posted).toEqual([])
  })
})

describe('zbc deploy --built', () => {
  const assets = (root: string) => {
    const file = path.join(root, 'wrangler.jsonc')
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    config.assets = { directory: './out' }
    fs.writeFileSync(file, JSON.stringify(config))
    fs.appendFileSync(path.join(root, '.gitignore'), 'out\n')
    execSync('git -c user.name=t -c user.email=t@example.com commit -qam assets', { cwd: root })
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim()
  }

  test('runs no build, and uploads what is there', async () => {
    const p = project({ build: { command: 'env > build.env' } })
    const head = assets(p.root)
    fs.mkdirSync(path.join(p.root, 'out'))
    fs.writeFileSync(path.join(p.root, 'out', 'index.html'), 'built')
    next(head)

    expect(await p.deploy({ built: true })).toContain('is now live')

    expect(fs.existsSync(path.join(p.root, 'build.env'))).toBe(false)
    expect(p.calls()).toHaveLength(1)
  })

  test('stops before the upload where nothing is built', async () => {
    const p = project()
    assets(p.root)
    expect(await failure(p.deploy({ built: true }))).toContain('missing or empty')
    fs.mkdirSync(path.join(p.root, 'out', 'empty'), { recursive: true })
    expect(await failure(p.deploy({ built: true }))).toContain('missing or empty')
    expect(p.calls()).toEqual([])
    expect(cloud.posted).toEqual([])
  })
})

describe('zbc apply writes the commit down', () => {
  const apply = async (root: string, bindings: unknown[] = []) => {
    const config = cloudflareModule.configSchema.parse({
      workdir: '.',
      accountId: 'acct-1',
      bindings,
    })
    await cloudflareModule.apply(config, {
      secrets: { CLOUDFLARE_API_TOKEN: 't' },
      imports: {},
      projectRoot: root,
    })
  }

  test('with --tag and --message', async () => {
    const p = project()
    await apply(p.root)
    expect(p.calls().at(-1)).toContain(`--tag ${p.head} --message zbc apply`)
  })

  test('a clean checkout is not called dirty for the config zbc generates', async () => {
    const p = project()
    await apply(p.root, BASE.bindings)
    expect(p.calls().at(-1)).toContain('wrangler.zbc-generated.json')
    expect(p.calls().at(-1)).toContain(`--tag ${p.head} --message zbc apply`)
  })

  test('not to a wrangler without the flags', async () => {
    const p = project()
    process.env.STUB_NO_TAG = '1'
    await apply(p.root)
    expect(p.calls().at(-1)).toStartWith('argv=deploy')
    expect(p.calls().at(-1)).not.toContain('--tag')
  })
})
