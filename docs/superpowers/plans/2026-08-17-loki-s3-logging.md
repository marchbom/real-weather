# Loki + Grafana Cloud 로깅 시스템 구현 플랜

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** siren 날씨 앱을 프론트엔드 테스트 클라이언트로 사용하여, Grafana Cloud 기반 로깅 파이프라인(프론트 → Collector → Grafana Cloud Loki → Grafana Explore/Dashboard)을 end-to-end로 검증한다.

**Architecture:** siren 앱은 로컬에서 실행 중인 Collector(`/api/logs`)로 로그를 POST한다. Collector는 Origin 검증 + Rate limiting 후 Grafana Cloud Loki 엔드포인트에 Basic Auth로 직접 push한다. Grafana Cloud UI(Explore + Dashboard)에서 traceId/tenantId 기반으로 조회한다. Collector가 서버 프로세스이므로 자격증명을 안전하게 보유할 수 있고, 브라우저가 Loki에 직접 push할 때 생기는 CORS/보안 문제가 없다.

**Tech Stack:** Grafana Cloud (무료 티어), Node.js 20 + Fastify 4 (Collector 로컬 실행), React 19 + TypeScript (siren)

---

## 파일 구조

**Collector (신규, 로컬 실행):**
```
collector/
├── package.json
├── index.mjs
└── .env
```

**siren 앱 (신규/수정):**
```
src/shared/lib/logger.ts            (신규)
src/shared/ui/ErrorBoundary.tsx     (신규)
src/shared/api/axiosInstance.ts     (수정 - traceId 생성 + 인터셉터 추가)
src/app/App.tsx                     (수정 - route 트래킹 추가)
.env                                (수정 - VITE_COLLECTOR_URL 추가)
```

---

## Task 1: Grafana Cloud 계정 생성 + Loki 자격증명 확보

**Files:** 없음 (브라우저)

- [ ] **Step 1: Grafana Cloud 계정 생성**

  `grafana.com` 접속 → "Create free account" → 이메일 인증 완료.

  무료 티어 제공 범위:
  - 로그 수집 50GB/월
  - 보존 기간 14일
  - Grafana UI 포함

- [ ] **Step 2: 스택 생성**

  로그인 후 My Account → "Create a stack" → 스택 이름 입력 → Region: **ap-southeast-1 (Singapore)** 선택 (한국과 가장 가까운 리전).

- [ ] **Step 3: Loki 자격증명 확보**

  생성된 스택 페이지 → Loki 섹션 → "Details" 클릭.

  아래 세 값을 메모:
  ```
  URL:      https://logs-prod-ap-southeast-1.grafana.net
  Username: 123456   (숫자 ID)
  Password: (API Key 생성 필요 — 다음 Step)
  ```

- [ ] **Step 4: API Key 생성**

  스택 페이지 → "Access Policies" 또는 Grafana UI → Administration → API Keys → "Add API key":
  - Name: `siren-test`
  - Role: `MetricsPublisher` (로그 push 권한 포함)

  생성된 키 값을 복사해 두기 (이후 다시 볼 수 없음).

- [ ] **Step 5: curl로 Loki 연결 확인**

  ```bash
  curl -s -o /dev/null -w "%{http_code}" \
    -u "USERNAME:API_KEY" \
    "https://logs-prod-ap-southeast-1.grafana.net/loki/api/v1/labels"
  ```

  Expected: `200`

---

## Task 2: Collector API 구현

> Collector는 `/api/logs`로 프론트 로그를 받아 Grafana Cloud Loki에 Basic Auth로 직접 push한다. 실서비스에서는 Spring Boot `/api/logs` 엔드포인트가 이 역할을 하고, 서버에 Promtail/Alloy를 설치해 수집한다. 여기서는 테스트용 Node.js 프로세스로 동일한 구조를 시뮬레이션한다.

**Files:**
- Create: `collector/package.json`
- Create: `collector/index.mjs`
- Create: `collector/.env`

- [ ] **Step 1: package.json 작성**

  `collector/package.json`:
  ```json
  {
    "name": "log-collector",
    "version": "1.0.0",
    "type": "module",
    "dependencies": {
      "@fastify/rate-limit": "^9.1.0",
      "fastify": "^4.28.1"
    }
  }
  ```

- [ ] **Step 2: index.mjs 작성**

  `collector/index.mjs`:
  ```javascript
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
  ```

- [ ] **Step 3: .env 작성**

  `collector/.env`:
  ```
  LOKI_URL=https://logs-prod-ap-southeast-1.grafana.net
  LOKI_USERNAME=여기에_숫자_ID
  LOKI_PASSWORD=여기에_API_KEY
  ALLOWED_ORIGINS=http://localhost:5173
  ENVIRONMENT=development
  ```

---

## Task 3: Collector 실행 + 동작 검증

**Files:** 없음

- [ ] **Step 1: 패키지 설치 + 실행**

  ```bash
  cd collector
  npm install
  node --env-file=.env index.mjs
  ```

  Expected (stderr):
  ```
  Collector listening on :3001
  ```

- [ ] **Step 2: 테스트 로그 전송**

  새 터미널에서:
  ```bash
  curl -s -o /dev/null -w "%{http_code}" \
    http://localhost:3001/api/logs \
    -X POST \
    -H "Content-Type: application/json" \
    -H "Origin: http://localhost:5173" \
    -d '{
      "timestamp": "2026-08-17T10:00:00.000Z",
      "traceId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "tenantId": "t_test",
      "membershipId": "m_test",
      "service": "siren-web",
      "level": "INFO",
      "message": "pipeline test",
      "userId": null,
      "endpoint": "/test",
      "method": "GET",
      "durationMs": 0,
      "statusCode": 200,
      "error": null,
      "meta": {}
    }'
  ```

  Expected: `204`

- [ ] **Step 3: Origin 차단 확인**

  ```bash
  curl -s -o /dev/null -w "%{http_code}" \
    http://localhost:3001/api/logs \
    -X POST \
    -H "Content-Type: application/json" \
    -H "Origin: http://evil.com" \
    -d '{"test": true}'
  ```

  Expected: `403`

---

## Task 4: Grafana Cloud에서 수신 확인 + 대시보드 생성

**Files:** 없음 (Grafana Cloud UI)

- [ ] **Step 1: Grafana Cloud Explore에서 로그 확인**

  스택 페이지 → "Launch" → Grafana UI 진입.

  Explore → 데이터 소스 `grafana-loki` 선택:
  ```logql
  {service="siren-web"}
  ```

  Expected: Task 3에서 보낸 테스트 로그 표시.

  > Grafana Cloud에 반영되기까지 최대 30초 소요될 수 있음.

- [ ] **Step 2: 기본 대시보드 생성**

  Dashboards → New → New dashboard → Add visualization.

  **패널 1 — 전체 로그 스트림:**
  - Visualization: Logs
  - Query: `{service="siren-web"} | json`
  - Title: `All Logs`

  **패널 2 — 에러 로그:**
  - Visualization: Logs
  - Query: `{service="siren-web", level="ERROR"} | json`
  - Title: `Errors`

  **패널 3 — 느린 API (1초 초과):**
  - Visualization: Logs
  - Query: `{service="siren-web"} | json | durationMs > 1000`
  - Title: `Slow API Calls (>1s)`

  **패널 4 — tenantId 기반 필터 (2단계 조회용):**
  - Visualization: Logs
  - Query: `{service="siren-web"} | json | tenantId="t_test"`
  - Title: `By Tenant`

  Save → 이름: `Siren Logs`

---

## Task 5: 프론트엔드 Logger 구현

> traceId는 팀 설계 문서 기준으로 사용자 액션(API 호출) 단위로 생성. Logger는 traceId를 외부에서 주입받는 구조로 설계하고, Axios 인터셉터에서 요청마다 새 traceId를 생성해 넘긴다.

**Files:**
- Create: `src/shared/lib/logger.ts`
- Modify: `.env`

- [ ] **Step 1: .env에 Collector URL 추가**

  `.env`:
  ```
  VITE_OPENWEATHER_API_KEY=...
  VITE_KAKAO_REST_API_KEY=...
  VITE_COLLECTOR_URL=http://localhost:3001
  ```

- [ ] **Step 2: logger.ts 작성**

  `src/shared/lib/logger.ts`:
  ```typescript
  type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

  export interface LogFields {
    traceId?: string
    tenantId?: string | null
    membershipId?: string | null
    userId?: string | null
    endpoint?: string | null
    method?: string | null
    durationMs?: number | null
    statusCode?: number | null
    error?: string | null
    meta?: Record<string, unknown>
  }

  interface LogEntry {
    timestamp: string
    traceId: string
    tenantId: string | null
    membershipId: string | null
    service: 'siren-web'
    level: LogLevel
    message: string
    userId: string | null
    endpoint: string | null
    method: string | null
    durationMs: number | null
    statusCode: number | null
    error: string | null
    meta: Record<string, unknown>
  }

  class Logger {
    private static instance: Logger
    private readonly collectorUrl: string

    private constructor() {
      this.collectorUrl = import.meta.env.VITE_COLLECTOR_URL ?? ''
    }

    static getInstance(): Logger {
      if (!Logger.instance) {
        Logger.instance = new Logger()
      }
      return Logger.instance
    }

    log(level: LogLevel, message: string, fields: LogFields = {}): void {
      if (!this.collectorUrl) return

      const entry: LogEntry = {
        timestamp: new Date().toISOString(),
        traceId: fields.traceId ?? crypto.randomUUID(),
        tenantId: fields.tenantId ?? null,
        membershipId: fields.membershipId ?? null,
        service: 'siren-web',
        level,
        message,
        userId: fields.userId ?? null,
        endpoint: fields.endpoint ?? null,
        method: fields.method ?? null,
        durationMs: fields.durationMs ?? null,
        statusCode: fields.statusCode ?? null,
        error: fields.error ?? null,
        meta: fields.meta ?? {},
      }

      fetch(`${this.collectorUrl}/api/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry),
        keepalive: true,
      }).catch(() => {})
    }

    info(message: string, fields?: LogFields): void { this.log('INFO', message, fields) }
    warn(message: string, fields?: LogFields): void { this.log('WARN', message, fields) }
    error(message: string, fields?: LogFields): void { this.log('ERROR', message, fields) }
    debug(message: string, fields?: LogFields): void { this.log('DEBUG', message, fields) }
  }

  export const logger = Logger.getInstance()
  ```

- [ ] **Step 3: 타입 체크 확인**

  ```bash
  npx tsc --noEmit
  ```

  Expected: 에러 없음

---

## Task 6: Axios 인터셉터 추가

**Files:**
- Modify: `src/shared/api/axiosInstance.ts`

- [ ] **Step 1: axiosInstance.ts 교체**

  `src/shared/api/axiosInstance.ts`:
  ```typescript
  import axios, { type AxiosError, type InternalAxiosRequestConfig } from "axios";
  import {
    API_BASE_URL,
    GEO_REVERSE_URL,
    KAKAO_GEOCODE_URL,
    KAKAO_REST_API_KEY,
  } from "../config/env";
  import { ERROR_MESSAGES } from "../constants/errorMessage";
  import { logger } from "../lib/logger";

  const startTimes = new WeakMap<InternalAxiosRequestConfig, number>()
  const traceIds = new WeakMap<InternalAxiosRequestConfig, string>()

  function attachInterceptors(instance: ReturnType<typeof axios.create>) {
    instance.interceptors.request.use((config) => {
      const traceId = crypto.randomUUID()
      startTimes.set(config, Date.now())
      traceIds.set(config, traceId)
      config.headers['X-Trace-Id'] = traceId
      return config
    })

    instance.interceptors.response.use(
      (response) => {
        const traceId = traceIds.get(response.config) ?? crypto.randomUUID()
        const durationMs = Date.now() - (startTimes.get(response.config) ?? Date.now())
        logger.info('API 응답', {
          traceId,
          endpoint: response.config.url ?? null,
          method: (response.config.method ?? 'get').toUpperCase(),
          statusCode: response.status,
          durationMs,
        })
        return response
      },
      (err: AxiosError) => {
        const config = err.config
        const traceId = config ? (traceIds.get(config) ?? crypto.randomUUID()) : crypto.randomUUID()
        const durationMs = config ? Date.now() - (startTimes.get(config) ?? Date.now()) : null
        logger.error('API 에러', {
          traceId,
          endpoint: config?.url ?? null,
          method: (config?.method ?? 'get').toUpperCase(),
          statusCode: err.response?.status ?? null,
          durationMs,
          error: err.message,
        })
        throw err
      }
    )
  }

  export const axiosInstance = axios.create({ baseURL: API_BASE_URL })
  attachInterceptors(axiosInstance)

  export const geocodingReverseAxios = axios.create({ baseURL: GEO_REVERSE_URL })
  attachInterceptors(geocodingReverseAxios)

  if (!KAKAO_REST_API_KEY) {
    throw new Error(ERROR_MESSAGES.LOCATION.KAKAO_API_ERROR);
  }

  export const kakaoAxios = axios.create({
    baseURL: KAKAO_GEOCODE_URL,
    headers: { Authorization: `KakaoAK ${KAKAO_REST_API_KEY}` },
  })
  attachInterceptors(kakaoAxios)
  ```

- [ ] **Step 2: 타입 체크 확인**

  ```bash
  npx tsc --noEmit
  ```

  Expected: 에러 없음

---

## Task 7: Error Boundary + Route 트래킹 추가

**Files:**
- Create: `src/shared/ui/ErrorBoundary.tsx`
- Modify: `src/app/App.tsx`

- [ ] **Step 1: ErrorBoundary.tsx 작성**

  `src/shared/ui/ErrorBoundary.tsx`:
  ```tsx
  import { Component, type ReactNode } from 'react'
  import { logger } from '@/shared/lib/logger'

  interface Props {
    children: ReactNode
    fallback?: ReactNode
  }

  interface State {
    hasError: boolean
  }

  export class ErrorBoundary extends Component<Props, State> {
    state: State = { hasError: false }

    static getDerivedStateFromError(): State {
      return { hasError: true }
    }

    componentDidCatch(error: Error, info: { componentStack: string }): void {
      logger.error('React 렌더링 에러', {
        error: error.message,
        meta: { componentStack: info.componentStack.slice(0, 500) },
      })
    }

    render(): ReactNode {
      if (this.state.hasError) {
        return this.props.fallback ?? (
          <div className="flex items-center justify-center h-screen text-white">
            오류가 발생했습니다. 새로고침 해주세요.
          </div>
        )
      }
      return this.props.children
    }
  }
  ```

- [ ] **Step 2: App.tsx 수정 — ErrorBoundary + Route 트래킹**

  `src/app/App.tsx`에 import 추가:
  ```tsx
  import { ErrorBoundary } from '@/shared/ui/ErrorBoundary'
  import { logger } from '@/shared/lib/logger'
  ```

  `App` 컴포넌트 내부 기존 `useEffect` 블록들 아래에 추가:
  ```tsx
  useEffect(() => {
    logger.info('페이지 이동', {
      meta: { page: location.pathname },
    })
  }, [location.pathname])
  ```

  기존 `<Routes>...</Routes>` 블록을 아래로 교체:
  ```tsx
  <ErrorBoundary>
    <Routes>
      <Route path="/" element={<CurrentWeatherPage />} />
      <Route path="/favorites" element={<FavoritesPage />} />
      <Route path="/favorites/add" element={<FavoriteAddPage />} />
      <Route path="/favorites/edit" element={<FavoriteEditPage />} />
      <Route path="/favorites/:id" element={<FavoriteDetailPage />} />
    </Routes>
  </ErrorBoundary>
  ```

- [ ] **Step 3: 빌드 확인**

  ```bash
  npm run build
  ```

  Expected: 에러 없음

---

## Task 8: End-to-End 검증

**Files:** 없음

- [ ] **Step 1: Collector 실행 확인**

  ```bash
  cd collector && node --env-file=.env index.mjs
  ```

  Expected (stderr): `Collector listening on :3001`

- [ ] **Step 2: siren 개발 서버 실행**

  ```bash
  npm run dev
  ```

- [ ] **Step 3: 앱에서 동작 수행**

  브라우저 `http://localhost:5173` 접속:
  1. 위치 권한 허용 → 날씨 데이터 로드
  2. 즐겨찾기 탭 이동
  3. 즐겨찾기 추가 탭 이동

- [ ] **Step 4: Grafana Cloud Explore에서 전체 로그 확인**

  Grafana Cloud → Explore → `grafana-loki`:
  ```logql
  {service="siren-web"} | json
  ```

  Expected: 페이지 이동 로그 + API 응답 로그가 시간순으로 표시됨.

- [ ] **Step 5: traceId로 단일 API 호출 흐름 추적**

  로그 한 줄 클릭 → `traceId` 값 복사:
  ```logql
  {service="siren-web"} | json | traceId="복사한-traceId-값"
  ```

  Expected: 해당 API 호출의 요청 + 응답 로그가 묶여 표시됨.

- [ ] **Step 6: tenantId 2단계 조회 확인**

  ```logql
  {service="siren-web"} | json | tenantId="t_test"
  ```

  Expected: `tenantId`가 `t_test`인 로그들만 필터링되어 표시됨.

---

## 프로덕션 전환 시 변경 사항

siren 테스트로 검증한 이후, 실제 서비스 전환 시 변경할 내용:

| 현재 (siren 테스트) | 실서비스 |
|---|---|
| Collector (Node.js `/api/logs`) | Spring Boot `/api/logs` 엔드포인트 |
| Collector → Grafana Cloud Loki push | Backend/RAG 서버에 Promtail/Alloy 설치 → Grafana Cloud로 전송 |
| `tenantId: "t_test"` (날씨 앱엔 없음) | JWT 검증된 실제 tenantId |
| `traceId`를 프론트에서 생성 | 프론트 생성 → `X-Trace-Id` 헤더 → Backend가 이어받기 (JwtAuthenticationFilter 수정, 팀 문서 5번) |
| `service: 'siren-web'` | `service: 'frontend' \| 'backend' \| 'rag'` |
| Grafana Cloud 무료 티어 | 로그량 증가 시 자체 구축(EC2 + Loki + S3) 전환 검토 |

---

## 기존 자체 구축 플랜과의 차이점

기존 플랜(`자체 구축 Loki + S3`)과 이 플랜(`Grafana Cloud`)의 차이를 정리합니다.

### 아키텍처 비교

| | Grafana Cloud 플랜 (현재) | 자체 구축 플랜 (기존) |
|---|---|---|
| **Loki 운영** | Grafana Labs가 관리 | EC2에 직접 설치 + 운영 |
| **데이터 저장** | Grafana Labs 서버 | 내 AWS S3 버킷 |
| **Grafana UI** | Grafana Cloud 제공 | EC2에 직접 설치 |
| **Collector 역할** | Grafana Cloud Loki에 직접 push | stdout에 JSON 출력 |
| **Alloy** | 불필요 | Docker 컨테이너 stdout 수집용으로 필요 |
| **실행 환경** | 로컬에서 Collector만 실행 | EC2 위 Docker Compose 전체 스택 |

### 인프라 비교

| | Grafana Cloud 플랜 (현재) | 자체 구축 플랜 (기존) |
|---|---|---|
| AWS S3 버킷 | 불필요 | 필요 |
| EC2 인스턴스 | 불필요 | 필요 (t3.small) |
| IAM Role/Policy | 불필요 | 필요 |
| Security Group | 불필요 | 필요 |
| Docker Compose | 불필요 | Loki + Alloy + Grafana + Collector |

### 비용/운영 비교

| | Grafana Cloud 플랜 (현재) | 자체 구축 플랜 (기존) |
|---|---|---|
| **초기 비용** | $0 (무료 티어) | EC2 $30~50/월 + S3 비용 |
| **로그 한도** | 50GB/월 (무료) | 제한 없음 (S3 용량 한도) |
| **보존 기간** | 14일 (무료) | 직접 설정 가능 |
| **운영 부담** | 없음 | Loki 업그레이드, 장애 대응 직접 |
| **데이터 통제** | Grafana Labs 서버 | 내 AWS 계정 |

### 태스크 수 비교

| | Grafana Cloud 플랜 (현재) | 자체 구축 플랜 (기존) |
|---|---|---|
| **전체 태스크** | 8개 | 15개 |
| **시작까지 소요** | 30분 내외 | 2~3시간 |

### 언제 자체 구축으로 전환하나

- 월 로그량이 50GB를 초과할 때
- 데이터를 내 AWS 계정 S3에 두어야 할 때 (보안/컴플라이언스)
- 14일 이상 보존이 필요할 때
- 비용이 Grafana Cloud 유료 플랜보다 EC2+S3가 더 저렴해질 때
