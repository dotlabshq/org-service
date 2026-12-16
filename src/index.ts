import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { logger } from 'hono/logger'
import { createEnv } from '@baseworks/sdk'
import { createApp } from './app.js'
import { ownIdentity } from './lib/own-identity.js'
import { orgFoldbase, registerDefinitionsWithRetry } from './lib/foldbase.js'
import { readiness } from './lib/ready.js'
import { admissionProblem } from './lib/admission.js'

const env = createEnv()

// org-service pins tenant 'platform' (FOLDBASE_TENANT); org ids are read-model
// keys, not tenants (ADR 0001). The foldbase sibling is its private store.
// Its token: a fixed FOLDBASE_TOKEN (deprecated) or, without one, a token from
// auth for audience `foldbase`, on org's own credential (ADR 0013). auth's
// /service-token reads only its own configuration: this waits on nothing that
// waits on org.
const { fb } = orgFoldbase(ownIdentity())

// In the background: auth or foldbase may not be up yet (a realm starts in no
// fixed order). Until it has worked the API answers 503 not_ready (Retry-After)
// and /readyz says so; /healthz stays 200.
const ready = readiness({ service: 'org-service', waiting_for: 'its projections are not registered with foldbase yet' })
void registerDefinitionsWithRetry(fb, { ready })

// A limit that is configured but cannot be asked about is not a limit: say so once, at boot.
const admission = admissionProblem()
if (admission) console.error(`[org] ADMISSION_URL is set but the product cannot be asked: ${admission}. Every action goes on.`)

const root = new Hono()
root.use('*', logger())
root.route('/', createApp(fb, { ready }))

const port = Number(env.var('PORT') ?? 3000)
serve({ fetch: root.fetch, port }, () => {
  console.log(`org-service listening on :${port}`)
})
