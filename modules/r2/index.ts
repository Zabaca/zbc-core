import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import {
  type ApiTokenSource,
  apiTokenFor,
  apiTokenSchema,
  CfError,
  cf,
  type CfOptions,
  tokenScopeHint,
} from '../cloudflare-api'

/**
 * r2: provisions a Cloudflare R2 bucket via the REST API (turso-style:
 * token through ctx.secret, idempotent list→create, console.log progress).
 *
 * Exists so bucket lifecycle is owned by infra instead of being a side effect
 * of `wrangler deploy` prompting to create a missing bucket. A worker wires
 * the bucket in through the cloudflare module's `r2Bindings` config, typically
 * as a `{ binding, from, output }` reference into this instance's outputs.
 *
 * Token scope: CLOUDFLARE_API_TOKEN needs Account → Workers R2 Storage: Edit.
 * Or set `apiToken` to take the token from an imported instance's output
 * (`{ from, output }`, e.g. a `cloudflare-token`'s `tokenValue`) or from another
 * key of secrets.yaml (`{ secret }`).
 */

/**
 * Named per-code guidance for this module's calls: the one genuinely
 * per-module part of a Cloudflare failure. Everything else about the envelope
 * (the base URL, the error shapes, the typed throw) is `../cloudflare-api`'s.
 */
const optsFor = (source: ApiTokenSource | undefined): CfOptions => ({
  hints: { 10000: tokenScopeHint(source, 'the Account → Workers R2 Storage: Edit scope') },
})

/** One declared expiry rule, before it is turned into the API's shape. */
export interface LifecycleRule {
  id: string
  prefix?: string
  deleteAfterDays: number
  enabled: boolean
}

/**
 * Declared rules as the body of `PUT /accounts/{a}/r2/buckets/{b}/lifecycle`.
 * Pure, and exported so the mapping (days to `maxAge` seconds, an absent prefix
 * to the whole bucket) is assertable without a bucket.
 */
export function lifecycleBody(rules: LifecycleRule[]): {
  rules: Array<Record<string, unknown>>
} {
  return {
    rules: rules.map((rule) => ({
      id: rule.id,
      enabled: rule.enabled,
      conditions: { prefix: rule.prefix ?? '' },
      deleteObjectsTransition: {
        condition: { type: 'Age', maxAge: rule.deleteAfterDays * 86400 },
      },
    })),
  }
}

export const r2Module = defineModule({
  name: 'r2',
  configSchema: z.object({
    /** Cloudflare account id (not a secret; it's in the dashboard URL). */
    accountId: z.string(),
    /** Where the token comes from when it is not CLOUDFLARE_API_TOKEN; see `apiTokenSchema`. */
    apiToken: apiTokenSchema.optional(),
    /** Bucket name: account-scoped, so namespace it per project/env. */
    bucketName: z.string(),
    /**
     * Location hint for new buckets (e.g. 'wnam', 'enam', 'weur'). Only
     * applied at creation; Cloudflare doesn't support relocating a bucket.
     */
    locationHint: z.string().optional(),
    /**
     * Object-expiry rules for this bucket, declared rather than clicked. Each
     * entry deletes objects under `prefix` (the whole bucket when omitted)
     * `deleteAfterDays` days after they were uploaded.
     *
     * The API has no per-rule endpoint, so an apply PUTs the WHOLE set and the
     * result is the set declared here. That is the point (retention is config,
     * and a re-apply repairs a rule somebody changed in the dashboard) and also
     * the caveat: a rule that exists only in the dashboard is removed by the
     * next apply. OMIT the field to manage lifecycle elsewhere: an absent
     * `lifecycle` sends no request and leaves whatever the bucket has.
     *
     * An EMPTY array is a declaration of NO rules, and this module PUTs
     * `{"rules": []}` for it. That is what the endpoint's shape implies and not
     * something that has been run: if Cloudflare refuses it the apply throws.
     */
    lifecycle: z
      .array(
        z.object({
          /** Rule id: stable, and what the API keys the rule on. */
          id: z.string(),
          /** Key prefix the rule applies to. Omit for the whole bucket. */
          prefix: z.string().optional(),
          /** Age at deletion, in days from upload. */
          deleteAfterDays: z.number().int().positive(),
          /** Declared but off: keeps the rule visible without it running. */
          enabled: z.boolean().default(true),
        }),
      )
      .optional(),
  }),
  outputs: z.object({
    bucketName: z.string(),
  }),
  async apply(config, ctx) {
    const apiToken = apiTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)
    const base = `/accounts/${config.accountId}/r2/buckets`

    const listing = await cf<{ buckets: Array<{ name: string }> }>(
      apiToken,
      'GET',
      `${base}?per_page=1000`,
      undefined,
      OPTS,
    )
    const exists = listing.buckets.some((b) => b.name === config.bucketName)

    if (exists) {
      console.log(`  Bucket "${config.bucketName}" already exists`)
    } else {
      await cf(
        apiToken,
        'POST',
        base,
        {
          name: config.bucketName,
          ...(config.locationHint ? { locationHint: config.locationHint } : {}),
        },
        OPTS,
      )
      console.log(
        `  Created bucket "${config.bucketName}"${config.locationHint ? ` (${config.locationHint})` : ''}`,
      )
    }

    if (config.lifecycle) {
      // PUT is the whole rule set, so this is idempotent by construction: the
      // same declaration applied twice leaves the same rules. `maxAge` is
      // seconds from upload, which is why the config says days.
      await cf(
        apiToken,
        'PUT',
        `${base}/${encodeURIComponent(config.bucketName)}/lifecycle`,
        lifecycleBody(config.lifecycle),
        OPTS,
      )
      console.log(
        config.lifecycle.length === 0
          ? `  Lifecycle on "${config.bucketName}": no rules`
          : `  Lifecycle set on "${config.bucketName}": ${config.lifecycle
              .map((r) => `${r.id} (${r.prefix ?? '*'} after ${r.deleteAfterDays}d)`)
              .join(', ')}`,
      )
    }

    return { bucketName: config.bucketName }
  },
  /**
   * Delete the bucket. NOTE: the management API refuses to delete a NON-EMPTY
   * bucket and has no object purge, so this (and therefore an `ephemeral: true`
   * r2 instance, whose destroy+re-apply the engine drives) only comes out clean
   * for buckets whose objects the app itself removes, or that stay small enough
   * to purge by hand. A refusal throws, marked as left standing: `zbc destroy`
   * reports it and carries on, and an ephemeral apply goes ahead over it
   * (ADR-0028). A bucket that is not there is a success.
   */
  async destroy(config, ctx) {
    const apiToken = apiTokenFor(config.apiToken, ctx)
    const OPTS = optsFor(config.apiToken)
    try {
      await cf(
        apiToken,
        'DELETE',
        `/accounts/${config.accountId}/r2/buckets/${encodeURIComponent(config.bucketName)}`,
        undefined,
        OPTS,
      )
      console.log(`  Deleted bucket "${config.bucketName}"`)
    } catch (err) {
      // 10006 is "no such bucket". A bare 404 is not enough: a wrong account
      // id answers one too.
      if (err instanceof CfError && err.has(10006)) {
        console.log(`  Bucket "${config.bucketName}" is already gone`)
        return
      }
      throw Object.assign(
        new Error(`Bucket "${config.bucketName}" was not deleted: ${(err as Error).message}`),
        { [Symbol.for('zbc.destroy.leftStanding')]: true },
      )
    }
  },
})
