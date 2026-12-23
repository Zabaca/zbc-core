import { afterEach, describe, expect, test } from 'bun:test'
import { classifySendingDns, cloudflareEmailModule, readSendingDnsRecord } from './index'

// Cloudflare's Email Sending API is beta and the module reads its record
// objects defensively, which is right. What was wrong is where the defensive
// value went: `String(r.status ?? r.state ?? 'unknown')` produced the literal
// 'unknown' when NEITHER field was present, and that string was then compared
// against active|verified|locked and reported as `Sending DNS pending`.
//
// So "I could not find the field" was printed as a claim about the customer's
// DNS. On cedarpad.com it fired on all four records (MX, SPF, DKIM, DMARC)
// every apply, while every one of them resolved correctly and `_dmarc` was
// `p=reject`, under which unaligned mail is refused rather than delivered. The
// passwordless login emails arriving were proof the records were fine.
//
// Absence and failure are different answers and only one of them is about DNS.

const rec = (over: Record<string, unknown> = {}) => ({
  type: 'TXT',
  name: '_dmarc.example.com',
  ...over,
})

describe('readSendingDnsRecord', () => {
  test('reads the status Cloudflare reported', () => {
    expect(readSendingDnsRecord(rec({ status: 'active' }), 'example.com').status).toBe('active')
  })

  test('accepts `state` as well, since the beta API has used both', () => {
    expect(readSendingDnsRecord(rec({ state: 'pending' }), 'example.com').status).toBe('pending')
  })

  // The defect, at its source: no status field must read as "not reported",
  // never as a status string that downstream comparisons can fail.
  test('reports null, not "unknown", when the API carried no status', () => {
    expect(readSendingDnsRecord(rec(), 'example.com').status).toBeNull()
  })

  test('labels the record by type and name, as the warning prints it', () => {
    expect(readSendingDnsRecord(rec({ type: 'MX', name: 'cf-bounce.example.com' }), 'x').key).toBe(
      'MX cf-bounce.example.com',
    )
  })

  test('falls back on the label only, where a wrong guess costs nothing', () => {
    const r = readSendingDnsRecord({}, 'example.com')
    expect(r.key).toBe('record example.com')
    expect(r.status).toBeNull()
  })
})

describe('classifySendingDns', () => {
  const read = (rs: Array<Record<string, unknown>>) =>
    classifySendingDns(rs.map((r) => readSendingDnsRecord(r, 'example.com')))

  test.each(['active', 'verified', 'locked'])('%s is live: neither pending nor unreported', (s) => {
    const v = read([rec({ status: s })])
    expect(v.pending).toEqual([])
    expect(v.unreported).toEqual([])
  })

  test('a reported status outside that set is pending: the real warning survives', () => {
    const v = read([rec({ status: 'initializing' })])
    expect(v.pending.map((p) => p.status)).toEqual(['initializing'])
    expect(v.unreported).toEqual([])
  })

  // The whole point. Four records with no status is not four broken records.
  test('records with no reported status are unreported, never pending', () => {
    const v = read([rec({ type: 'MX' }), rec({ type: 'TXT' })])
    expect(v.pending).toEqual([])
    expect(v.unreported).toHaveLength(2)
  })

  test('a mixed answer separates the two rather than merging them', () => {
    const v = read([rec({ status: 'active' }), rec({ status: 'initializing' }), rec()])
    expect(v.pending).toHaveLength(1)
    expect(v.unreported).toHaveLength(1)
  })

  test('no records at all is not a problem to report', () => {
    const v = classifySendingDns([])
    expect(v.pending).toEqual([])
    expect(v.unreported).toEqual([])
  })
})

// ── the envelope this module no longer owns ─────────────────────────────────
//
// Until 2026-09-02 this file carried a private `cfFetch` with its own error
// types and its own copy of the base URL. It now calls `../cloudflare-api`, and
// the two things the copy did that the seam did not (a typed error carrying
// the status, and per-code scope guidance) moved into the seam as `CfError`
// and `CfOptions.hints` rather than being dropped.
//
// The scope hint is the operator-facing half: a 10000 means the token is short
// a scope, and which five scopes it needs is the only thing this module knows
// that the seam does not.

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const CONFIG = {
  accountId: 'acct-1',
  zoneId: 'zone-1',
  domain: 'mail.example.com',
  enableSending: true,
}

async function applyAgainst(body: unknown, status: number): Promise<Error> {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch
  try {
    await cloudflareEmailModule.apply(cloudflareEmailModule.configSchema.parse(CONFIG), {
      secrets: { CLOUDFLARE_API_TOKEN: 'tok' },
      imports: {},
      projectRoot: '/tmp',
    })
  } catch (e) {
    return e as Error
  }
  throw new Error('expected apply to throw')
}

describe('a failure Cloudflare reported', () => {
  test('the undocumented `{code, error}` shape surfaces its code', async () => {
    // The 2026-08-15 shape. The old copy read `e.message` only, so this
    // arrived as `…failed (HTTP 403): undefined: undefined`.
    const err = await applyAgainst(
      { success: false, result: null, errors: [{ code: 1010, error: 'auth.forbidden' }] },
      403,
    )
    expect(err.message).toContain('1010')
    expect(err.message).toContain('auth.forbidden')
  })

  test('a 10000 still names all five token scopes the operator has to grant', async () => {
    const err = await applyAgainst(
      { success: false, result: null, errors: [{ code: 10000, message: 'Authentication error' }] },
      403,
    )
    expect(err.message).toContain('Zone → Email Routing Rules: Edit')
    expect(err.message).toContain('Zone → Zone Settings: Edit')
    expect(err.message).toContain('Zone → DNS: Edit')
    expect(err.message).toContain('Account → Email Sending: Edit')
    expect(err.message).toContain('Account → Email Routing Addresses: Edit')
    expect(err.message).toContain('https://dash.cloudflare.com/profile/api-tokens')
  })

  test('a 10105 says the account needs a Workers Paid plan, not "authentication"', async () => {
    const err = await applyAgainst(
      { success: false, result: null, errors: [{ code: 10105, message: 'not entitled' }] },
      403,
    )
    expect(err.message).toContain('Workers Paid plan')
    expect(err.message).not.toContain('Email Routing Rules')
  })
})

describe('apiToken and zoneId from somewhere other than this file', () => {
  /** A Cloudflare that refuses everything, and remembers what it was asked and by whom. */
  function refuseAll(): Array<{ path: string; token: string }> {
    const seen: Array<{ path: string; token: string }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        path: new URL(typeof input === 'string' ? input : input.toString()).pathname,
        token: new Headers(init?.headers).get('authorization') ?? '',
      })
      return new Response(
        JSON.stringify({
          success: false,
          result: null,
          errors: [{ code: 10000, message: 'Authentication error' }],
        }),
        { status: 403 },
      )
    }) as typeof fetch
    return seen
  }
  const run = (over: Record<string, unknown>, ctx: Record<string, unknown>) =>
    cloudflareEmailModule
      .apply(cloudflareEmailModule.configSchema.parse({ ...CONFIG, ...over }), {
        secrets: { CLOUDFLARE_API_TOKEN: 'tok' },
        imports: {},
        projectRoot: '/tmp',
        ...ctx,
      } as never)
      .then(
        () => undefined,
        (e: Error) => e,
      )
  const imports = {
    'mail-token': { tokenValue: 'minted-tok' },
    zone: { zoneId: 'zone-from-import' },
  }

  test('an imported token is the one sent, and a refusal names where it came from', async () => {
    const seen = refuseAll()
    const error = await run({ apiToken: { from: 'mail-token', output: 'tokenValue' } }, { imports })
    expect(seen[0]?.token).toBe('Bearer minted-tok')
    expect(error?.message).toContain('mail-token')
    expect(error?.message).toContain('Email Sending: Edit')
    expect(error?.message).not.toContain('CLOUDFLARE_API_TOKEN')
  })

  test('a named secret is read in place of CLOUDFLARE_API_TOKEN', async () => {
    const seen = refuseAll()
    await run({ apiToken: { secret: 'CLIENT_TOKEN' } }, { secrets: { CLIENT_TOKEN: 'client-tok' } })
    expect(seen[0]?.token).toBe('Bearer client-tok')
  })

  test('with neither, CLOUDFLARE_API_TOKEN is still the token and still the name in the hint', async () => {
    const seen = refuseAll()
    const error = await run({}, {})
    expect(seen[0]?.token).toBe('Bearer tok')
    expect(error?.message).toContain('CLOUDFLARE_API_TOKEN')
  })

  test('a zoneId reference is resolved from the imported zone', async () => {
    const seen = refuseAll()
    await run({ zoneId: { from: 'zone', output: 'zoneId' } }, { imports })
    expect(seen[0]?.path).toContain('/zones/zone-from-import/')
  })

  test('a zoneId naming an instance that is not imported fails before any call', async () => {
    const seen = refuseAll()
    const error = await run({ zoneId: { from: 'ghost', output: 'zoneId' } }, {})
    expect(error?.message).toContain('ghost')
    expect(seen).toHaveLength(0)
  })
})

describe('the zone by name', () => {
  const NAMED = { accountId: 'acct-1', zone: 'example.com', domain: 'mail.example.com' }
  const parse = (over: Record<string, unknown>) => cloudflareEmailModule.configSchema.parse(over)
  const ctx = { secrets: { CLOUDFLARE_API_TOKEN: 'tok' }, imports: {}, projectRoot: '/tmp' }

  test('exactly one of zone and zoneId', () => {
    expect(() => parse({ ...NAMED, zoneId: 'zone-1' })).toThrow(/exactly one/)
    expect(() => parse({ accountId: 'acct-1', domain: 'mail.example.com' })).toThrow(/exactly one/)
    expect(() => parse(NAMED)).not.toThrow()
  })

  test('a name is looked up once, and the id it finds is the one every call uses', async () => {
    const paths: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      paths.push(url.pathname + url.search)
      if (url.pathname === '/client/v4/zones') {
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            result: [{ id: 'zone-found', name: 'example.com' }],
          }),
        )
      }
      return new Response(
        JSON.stringify({ success: false, result: null, errors: [{ code: 10000, message: 'no' }] }),
        { status: 403 },
      )
    }) as typeof fetch
    await cloudflareEmailModule.apply(parse(NAMED), ctx as never).catch(() => undefined)
    expect(paths[0]).toBe('/client/v4/zones?name=example.com')
    expect(paths.filter((p) => p.startsWith('/client/v4/zones?'))).toHaveLength(1)
    expect(paths[1]).toContain('/zones/zone-found/')
  })

  test('a name the account does not hold says so, and what else it could be', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, errors: [], result: [] }))) as typeof fetch
    const error = await cloudflareEmailModule.apply(parse(NAMED), ctx as never).then(
      () => undefined,
      (e: Error) => e,
    )
    expect(error?.message).toContain('Zone "example.com" not found')
    expect(error?.message).toContain('Zone Read')
  })
})

// ── destroy ─────────────────────────────────────────────────────────────────
//
// Every step of it used to log its failure and return, so the engine said
// `destroyed` over rules that were still forwarding mail.

const writes = (calls: string[]) => calls.filter((c) => !c.startsWith('GET '))

const rule = (id: string, value?: string) => ({
  id,
  name: `zbc:${value ?? id}`,
  matchers: value ? [{ type: 'literal', field: 'to', value }] : [],
})

describe('destroy', () => {
  const Z = '/client/v4/zones/zone-1'
  const RULES = [
    {
      id: 'r-a',
      name: 'zbc:a@example.com',
      matchers: [{ type: 'literal', value: 'a@example.com' }],
    },
    {
      id: 'r-b',
      name: 'zbc:b@example.com',
      matchers: [{ type: 'literal', value: 'b@example.com' }],
    },
    { id: 'r-own', name: 'by hand', matchers: [{ type: 'literal', value: 'c@example.com' }] },
    { id: 'r-all', name: 'zbc:catch-all', enabled: true, matchers: [{ type: 'all' }] },
  ]

  type Answer = [result: unknown, status?: number]

  /** A zone with everything on it; `answers` overrides a `METHOD path` route. */
  function install(answers: Record<string, Answer> = {}, rules: unknown[] = RULES): string[] {
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      const method = init?.method ?? 'GET'
      const key = `${method} ${url.pathname.replace(Z, '')}`
      calls.push(key)
      const [result, status = 200] =
        answers[key] ??
        (key === 'GET /email/routing/rules'
          ? [url.searchParams.get('page') === '2' ? rules.slice(50) : rules.slice(0, 50)]
          : key === 'GET /email/sending/subdomains'
            ? [[{ tag: 'sub-1', name: 'example.com', enabled: true }]]
            : key === 'GET /dns_records'
              ? [[]]
              : [{}])
      const ok = status < 300
      return new Response(
        JSON.stringify({
          success: ok,
          errors: ok ? [] : [{ code: status, message: `HTTP ${status} from the stub` }],
          result,
        }),
        { status },
      )
    }) as typeof fetch
    return calls
  }

  const config = () =>
    cloudflareEmailModule.configSchema.parse({
      accountId: 'acct-1',
      zoneId: 'zone-1',
      domain: 'example.com',
      enableSending: true,
      enableRouting: true,
      catchAll: { action: 'drop' },
    })
  const thrown = () =>
    cloudflareEmailModule.destroy!(config(), {
      secrets: { CLOUDFLARE_API_TOKEN: 'tok' },
      imports: {},
      projectRoot: '/tmp',
    }).then(
      () => undefined,
      (e: Error) => e,
    )

  const EVERY_STEP = [
    'DELETE /email/routing/rules/r-a',
    'DELETE /email/routing/rules/r-b',
    'PUT /email/routing/rules/catch_all',
    'POST /email/routing/disable',
    'DELETE /email/sending/subdomains/sub-1',
  ]

  test('removes its own rules, and resets the catch-all rather than deleting it', async () => {
    const calls = install()
    expect(await thrown()).toBeUndefined()
    expect(writes(calls)).toEqual(EVERY_STEP)
  })

  test('one rule that will not delete does not stop the rest, and is named', async () => {
    const calls = install({ 'DELETE /email/routing/rules/r-a': [null, 500] })
    const error = await thrown()

    expect(writes(calls)).toEqual(EVERY_STEP)
    expect(error?.message).toContain('example.com still stands')
    expect(error?.message).toContain('rule zbc:a@example.com')
    expect(error?.message).not.toContain('zbc:b@example.com')
    expect((error as never)?.[Symbol.for('zbc.destroy.leftStanding')]).toBe(true)
  })

  test('rules past the first page are removed too', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      id: `r-${i}`,
      name: `zbc:${i}@example.com`,
      matchers: [{ type: 'literal', value: `${i}@example.com` }],
    }))
    const calls = install({}, many)
    expect(await thrown()).toBeUndefined()
    expect(calls).toContain('DELETE /email/routing/rules/r-50')
  })

  test('a rule or a sending domain that is already gone is a success', async () => {
    install({
      'DELETE /email/routing/rules/r-a': [null, 404],
      'DELETE /email/sending/subdomains/sub-1': [null, 404],
    })
    expect(await thrown()).toBeUndefined()
  })

  test('a catch-all or routing refused but already off is a success', async () => {
    install({
      'PUT /email/routing/rules/catch_all': [null, 400],
      'GET /email/routing/rules/catch_all': [{ enabled: false }],
      'POST /email/routing/disable': [null, 400],
      'GET /email/routing': [{ enabled: false }],
    })
    expect(await thrown()).toBeUndefined()
  })

  test('a token refused everywhere names all five things that still stand', async () => {
    const refused: Answer = [null, 403]
    install({
      'GET /email/routing/rules': refused,
      'PUT /email/routing/rules/catch_all': refused,
      'GET /email/routing/rules/catch_all': refused,
      'POST /email/routing/disable': refused,
      'GET /email/routing': refused,
      'GET /email/sending/subdomains': refused,
    })
    const message = (await thrown())?.message
    expect(message).toContain('routing rules')
    expect(message).toContain('catch-all')
    expect(message).toContain('routing on the zone')
    expect(message).toContain('sending domain example.com')
  })

  const run = async (over: Record<string, unknown>) => {
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => void lines.push(args.join(' '))
    try {
      await cloudflareEmailModule.destroy!(
        cloudflareEmailModule.configSchema.parse({
          accountId: 'acct-1',
          zoneId: 'zone-1',
          domain: 'example.com',
          ...over,
        }),
        { secrets: { CLOUDFLARE_API_TOKEN: 'tok' }, imports: {}, projectRoot: '/tmp' },
      )
      return lines.join('\n')
    } finally {
      console.log = log
    }
  }

  test('a sending-only instance leaves every routing thing alone, and never asks about it', async () => {
    const calls = install({ 'GET /email/routing/rules': [null, 403] })
    const log = await run({})

    expect(calls).toEqual([
      'GET /email/sending/subdomains',
      'DELETE /email/sending/subdomains/sub-1',
    ])
    expect(log).toContain('declares no routing')
  })

  test('a catch-all this instance does not declare is another one’s, and stays', async () => {
    const calls = install()
    await run({ enableRouting: true, enableSending: false })

    expect(writes(calls)).toEqual([
      'DELETE /email/routing/rules/r-a',
      'DELETE /email/routing/rules/r-b',
      'POST /email/routing/disable',
    ])
  })

  test('only the rules of its own domain are removed', async () => {
    const calls = install({}, [
      rule('r-own', 'a@example.com'),
      rule('r-case', 'B@Example.com'),
      rule('r-sub', 'a@mail.example.com'),
      rule('r-other', 'a@notexample.com'),
      rule('r-bare'),
    ])
    const log = await run({ enableRouting: true, enableSending: false })

    expect(writes(calls)).toEqual([
      'DELETE /email/routing/rules/r-own',
      'DELETE /email/routing/rules/r-case',
      'POST /email/routing/disable',
    ])
    expect(log).toContain('Left rule zbc:r-bare')
  })

  test('routing DNS still on the domain is printed', async () => {
    install({
      'GET /dns_records': [
        [
          { type: 'MX', name: 'example.com', content: 'route1.mx.cloudflare.net' },
          {
            type: 'TXT',
            name: 'example.com',
            content: 'v=spf1 include:_spf.mx.cloudflare.net ~all',
          },
          { type: 'MX', name: 'example.com', content: 'mx.elsewhere.test' },
        ],
      ],
    })
    const log = await run({ enableRouting: true, enableSending: false })

    expect(log).toContain('still in DNS')
    expect(log).toContain('MX example.com route1.mx.cloudflare.net')
    expect(log).toContain('TXT example.com')
    expect(log).not.toContain('mx.elsewhere.test')
  })
})
