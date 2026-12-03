import { resolve } from 'node:path'
import { db } from './db'

export function webhookEnvironment(): NodeJS.ProcessEnv {
  return process.env.POISE_MODE === 'service' && db.name !== ':memory:'
    ? { AGENT_INTERFACE_REVIEW_EVENTS_DB: resolve(db.name) } : {}
}
