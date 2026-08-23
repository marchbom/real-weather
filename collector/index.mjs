import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'

const app = Fastify({ logger: false })
const LOKI_URL = process.env.LOKI_URL
const LOKI_USERNAME = process.env.LOKI_USERNAME
const LOKI_PASSWORD = process.env.LOKI_PASSWORD
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim())
const REQUIRED_FIELDS = ['timestamp', 'traceId', 'service', 'level', 'message']
const VALID_LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR']

if (!LOKI_URL || !LOKI_USERNAME || !LOKI_PASSWORD) {
  process.stderr.write('Missing LOKI_URL, LOKI_USERNAME, or LOKI_PASSWORD\n')
  process.exit(1)
}

const LOKI_AUTH = Buffer.from(`${LOKI_USERNAME}:${LOKI_PASSWORD}`).toString('base64')

await app.register(rateLimit, { max: 200, timeWindow: '1 minute' })

function setCorsHeaders(reply, origin) {
  reply.header('Access-Control-Allow-Origin', origin)
  reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS')
  reply.header('Access-Control-Allow-Headers', 'Content-Type')
}

app.options('/api/logs', async (req, reply) => {
  const origin = req.headers.origin || ''
  if (!ALLOWED_ORIGINS.includes(origin)) return reply.status(403).send()
  setCorsHeaders(reply, origin)
  return reply.status(204).send()
})

app.post('/api/logs', async (req, reply) => {
  const origin = req.headers.origin || ''
  if (!ALLOWED_ORIGINS.includes(origin)) {
    return reply.status(403).send({ error: 'Forbidden origin' })
  }
  setCorsHeaders(reply, origin)

  const log = req.body
  if (!log || typeof log !== 'object') {
    return reply.status(400).send({ error: 'Body must be JSON object' })
  }

  for (const field of REQUIRED_FIELDS) {
    if (!log[field]) {
      return reply.status(400).send({ error: `Missing required field: ${field}` })
    }
  }

  if (!VALID_LEVELS.includes(String(log.level).toUpperCase())) {
    return reply.status(400).send({ error: `Invalid level: ${log.level}` })
  }

  const tsNs = String(BigInt(Date.now()) * 1_000_000n)

  const lokiPayload = {
    streams: [{
      stream: {
        service: String(log.service),
        level: String(log.level).toUpperCase(),
        environment: process.env.ENVIRONMENT || 'development',
      },
      values: [[tsNs, JSON.stringify({ ...log, level: String(log.level).toUpperCase() })]]
    }]
  }

  const res = await fetch(`${LOKI_URL}/loki/api/v1/push`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Basic ${LOKI_AUTH}`,
    },
    body: JSON.stringify(lokiPayload),
  })

  if (!res.ok) {
    const text = await res.text()
    return reply.status(502).send({ error: 'Loki push failed', detail: text })
  }

  return reply.status(204).send()
})

await app.listen({ port: 3001, host: '127.0.0.1' })
process.stderr.write('Collector listening on :3001\n')
