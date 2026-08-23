const COLLECTOR_URL = import.meta.env.VITE_COLLECTOR_URL ?? 'http://localhost:3001'

interface LogPayload {
  timestamp: string
  traceId: string
  tenantId: string
  membershipId: string
  service: string
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'
  message: string
  userId?: string
  endpoint?: string
  method?: string
  durationMs?: number
  statusCode?: number
  error?: string | null
  meta?: Record<string, unknown>
}

function send(payload: LogPayload): void {
  try {
    fetch(`${COLLECTOR_URL}/api/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {})
  } catch {
    // fire-and-forget: never throw
  }
}

function buildPayload(
  level: LogPayload['level'],
  message: string,
  extra: Partial<LogPayload> = {},
  traceId: string,
): LogPayload {
  return {
    timestamp: new Date().toISOString(),
    traceId,
    tenantId: 't_test',
    membershipId: 'm_test',
    service: 'siren-web',
    level,
    message,
    ...extra,
  }
}

export const logger = {
  info(message: string, extra?: Partial<LogPayload>, traceId = crypto.randomUUID()) {
    send(buildPayload('INFO', message, extra, traceId))
  },
  warn(message: string, extra?: Partial<LogPayload>, traceId = crypto.randomUUID()) {
    send(buildPayload('WARN', message, extra, traceId))
  },
  error(message: string, extra?: Partial<LogPayload>, traceId = crypto.randomUUID()) {
    send(buildPayload('ERROR', message, extra, traceId))
  },
  debug(message: string, extra?: Partial<LogPayload>, traceId = crypto.randomUUID()) {
    send(buildPayload('DEBUG', message, extra, traceId))
  },
}
