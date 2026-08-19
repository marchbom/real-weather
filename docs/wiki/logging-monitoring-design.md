# 로그/모니터링 시스템 설계안

> 개발팀 회의용 문서. 결정 사항은 [13번 회의 안건](#13-결정이-필요한-사항-회의-안건) 참고.

---

## 0. 요약 — 오늘 이 얘기를 하는 이유

**지금 상태:**

- 백엔드에 이미 요청 추적 ID가 부분적으로 존재 (`JwtAuthenticationFilter`)
  - 매 요청마다 traceId(UUID)를 무조건 새로 생성해서 MDC에 넣고, 응답 헤더 `X-Trace-Id`로 내려줌
  - JWT 인증 성공 시 검증된 `tenantId`를 MDC에 추가 (헤더 값을 그대로 믿지 않고 서버가 검증한 값을 쓴다는 원칙은 이미 지켜지고 있음)

**없는 것:**

1. Frontend/RAG가 이미 갖고 있는 traceId를 이어받는 기능 — 지금은 backend가 항상 새로 만들어서 덮어씀
2. `membershipId`는 MDC에 없음
3. RAG 서버 호출 시 traceId를 실어 보내는 로직 없음
4. 세 서버가 같은 로그 스키마로 안 쌓임 → 지금은 "요청 하나를 프론트~RAG까지 끝까지 추적"이 불가능

**이 문서의 제안:**

기존 `traceId`/`X-Trace-Id` 네이밍을 그대로 유지한 채:

1. Frontend가 최초 생성 → Backend가 이어받기(현재 무조건 재생성 → **수정 필요**) → RAG까지 전파
2. `tenantId`/`membershipId`를 traceId와 동일하게 전 구간 전파
3. 세 서버 공통 JSON 로그 스키마
4. Loki+S3 기반 수집/조회 체계

**회의에서 결정이 필요한 것:**

- ID 이름: 기존 그대로 `traceId`/`X-Trace-Id` vs 업계 표준 `X-Request-Id` — 이 문서는 기존 네이밍 유지를 전제로 작성
- 로그 저장 스택: ELK가 아니라 Loki + S3로 최종 제안 ([10~12번 근거](#10-저장소-선택--왜-elk가-아니라-loki인가))
- 매니지드(Grafana Cloud) vs 자체 구축(인스턴스 1대)
- 구현 우선순위/담당자 배정 ([14번 체크리스트](#14-최소-구현-체크리스트) 기준)

---

## 1. 목표

- Frontend → Backend → RAG로 이어지는 하나의 사용자 액션을 traceId 하나로 끝까지 추적
- 장애/지연 발생 시 어느 서버, 어느 구간에서 문제인지 즉시 특정
- 추후 서비스가 늘어나도 확장 가능한 구조로 설계 (지금은 3개 서버, 분산 트레이싱 표준에 맞춰두면 나중에 편함)

---

## 2. 전체 흐름

```
[Client]
   │  (traceId 없음, 최초 요청)
   ▼
[Frontend Server]  ── traceId 생성 (UUID v4)
   │  header: X-Trace-Id: {traceId}
   ▼
[Backend Server]  ── header에서 traceId 수신, 없으면 자체 생성 (fallback)
   │  ⚠️ 현재는 이 부분이 없음 — JwtAuthenticationFilter가 무조건 재생성 (수정 필요, 5번 참고)
   │  header: X-Trace-Id: {traceId}
   ▼
[RAG Server]  ── header에서 traceId 수신
   │  ⚠️ 현재 RAG 호출 시 헤더 전파 로직 자체가 없음 (신규 구현, 5번 참고)
   ▼
모든 로그에 traceId 포함 → 로그 수집기에서 traceId로 필터링하면
프론트~RAG 전체 타임라인이 한 번에 나옴
```

**traceId는 어디서 생성하나?**

가장 앞단(Frontend, 혹은 API Gateway가 있다면 거기)에서 최초 1회 생성하고, 이후 모든 하위 서버는 이어받아서만 사용. 각 서버가 자체적으로 새로 만들면 추적이 끊기므로 "받으면 그대로 쓰고, 없을 때만 생성"이 원칙 — 지금 Backend는 이 원칙을 안 지키고 있어 가장 먼저 고쳐야 할 부분.

---

## 3. traceId 규칙

| 항목 | 값 |
|---|---|
| 포맷 | UUID v4 (예: `a1b2c3d4-e5f6-7890-abcd-ef1234567890`) |
| 전파 방식 | HTTP 요청 헤더 `X-Trace-Id` (기존 백엔드 응답 헤더와 동일 이름 유지) |
| 생성 위치 | Frontend (최초 진입점) — 현재는 Backend가 최초 생성 위치 (개선 대상) |
| 생성 시점 | 사용자 액션 시작 시 (예: 버튼 클릭, API 호출 직전) |
| 하위 서버 처리 | 헤더 값 그대로 사용, 없으면 자체 생성 후 로그에 `traceId_origin: fallback` 표시 |

### 멀티 테넌트 식별자 (필수)

우리 서비스는 멀티 테넌트 구조이므로 아래 두 값은 선택이 아니라 traceId와 동일하게 모든 서버에 전파해야 하는 필수 식별자.

| 항목 | 값 |
|---|---|
| `tenantId` | 요청이 속한 테넌트(조직) 식별자 — 이미 JWT 인증 성공 시 MDC에 들어가고 있음 |
| `membershipId` | 해당 테넌트 내에서 사용자의 멤버십(소속) 식별자 — 한 유저가 여러 테넌트에 속할 수 있으므로 `userId`만으로는 "어느 테넌트 소속으로 요청했는지"를 알 수 없음. 현재 MDC에 없음 (추가 필요) |

**전파 방식:** `X-Trace-Id`와 동일하게 헤더로 전달 (`X-Tenant-Id`, `X-Membership-Id`) — 단, Frontend→Backend 구간은 아래 신뢰 원점 원칙 때문에 이 헤더 값을 그대로 신뢰하지 않음.

**신뢰 원점:** Frontend가 갖고 있는 값을 그냥 믿으면 안 됨. Backend가 JWT/세션을 검증하면서 얻은 `tenantId`/`membershipId`를 진짜 기준값으로 삼고, 이후 RAG 호출 시에도 이 검증된 값을 실어 보내야 함. RAG가 벡터 검색 범위를 `tenantId`로 스코핑한다면 특히 중요 — 헤더 값을 무조건 신뢰하면 테넌트 간 데이터 누출 위험이 생김.

Frontend 자체 로그(사용자 액션 등)에는 참고용으로 넣어도 무방하지만, "이 값을 근거로 실제 데이터 접근 범위를 결정하는 로직"은 항상 Backend 검증값 기준으로 동작해야 함.

**추가로 넣으면 좋은 식별자 (선택):**

- `sessionId` — 같은 사용자의 여러 traceId를 묶어서 보고 싶을 때
- `userId` — 특정 유저 단위로 필터링하고 싶을 때
- `spanId` / `parentSpanId` — 나중에 OpenTelemetry로 확장할 때를 대비 (지금은 없어도 무방)

---

## 4. 로그 포맷 (공통 스키마)

세 서버 모두 같은 JSON 스키마로 로그를 남기는 것이 핵심. 필드명이 서버마다 다르면 나중에 검색/집계가 지옥이 됨.

```json
{
  "timestamp": "2026-08-12T09:23:11.482Z",
  "traceId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "tenantId": "t_5821",
  "membershipId": "m_3390",
  "service": "backend",
  "level": "INFO",
  "message": "chat completion request received",
  "userId": "u_1029",
  "endpoint": "/api/chat",
  "method": "POST",
  "durationMs": 182,
  "statusCode": 200,
  "error": null,
  "meta": {}
}
```

**필드 설명:**

| 필드 | 설명 |
|---|---|
| `service` | `frontend` \| `backend` \| `rag` 고정값 |
| `level` | `DEBUG` / `INFO` / `WARN` / `ERROR` |
| `tenantId` / `membershipId` | 멀티 테넌트 컨텍스트 — traceId처럼 세 서버 모두에 전파 (3번 참고) |
| `durationMs` | 해당 서버에서 처리한 구간의 소요 시간 (구간별 병목 파악용) |
| `meta` | 서버별로 다른 부가 정보 (RAG라면 `retrievedDocsCount`, `vectorDbLatencyMs` 등) |

---

## 5. 서버별 구현 방안

### Frontend — React

- 사용자 액션(버튼 클릭, API 호출 직전) 시점에 traceId 생성
- axios 인터셉터로 모든 요청에 자동으로 헤더를 실어 보내면 매 호출마다 수동으로 넣을 필요 없음
- 브라우저 로그는 서버로 전송해야 중앙 수집이 가능함 — 별도 `/api/logs` 엔드포인트로 배치 전송하거나, Sentry/LogRocket 같은 RUM 툴 사용 권장

```javascript
// api/client.js
import axios from 'axios';

const apiClient = axios.create({ baseURL: '/api' });

apiClient.interceptors.request.use((config) => {
  const traceId = crypto.randomUUID();
  config.headers['X-Trace-Id'] = traceId;
  config._traceId = traceId; // 응답 로깅용으로 보관
  return config;
});

apiClient.interceptors.response.use(
  (response) => {
    logger.info({
      traceId: response.config._traceId,
      service: 'frontend',
      message: 'api call succeeded',
      endpoint: response.config.url,
      durationMs: /* start 시각 기록해서 계산 */ undefined,
    });
    return response;
  },
  (error) => {
    logger.error({
      traceId: error.config?._traceId,
      service: 'frontend',
      message: 'api call failed',
      error: error.message,
    });
    return Promise.reject(error);
  }
);
```

### Backend — Spring Boot

변경 대상은 기존 `JwtAuthenticationFilter`. 아래 두 가지만 고치면 됨:

1. `String traceId = UUID.randomUUID().toString();` → 요청 헤더 `X-Trace-Id`에 값이 있으면 그 값을 쓰고, 없을 때만 새로 생성 (지금은 무조건 새로 생성해서 Frontend가 보낸 값을 버림)
2. `MDC.put(MDC_TENANT_ID, ...)` 옆에 `MDC.put("membershipId", authentication.getMembershipId())` 추가

```java
// JwtAuthenticationFilter.doFilterInternal() 상단 — 변경 후
String traceId = request.getHeader(HEADER_TRACE_ID);
if (!StringUtils.hasText(traceId)) {
    traceId = UUID.randomUUID().toString();
    MDC.put("traceIdOrigin", "fallback"); // 프론트가 못 보낸 경우 표시
}
MDC.put(MDC_TRACE_ID, traceId);
response.setHeader(HEADER_TRACE_ID, traceId);

// JWT 인증 성공 블록 안 — membershipId 추가
TenantContext.setTenantId(authentication.getTenantId());
MDC.put(MDC_TENANT_ID, authentication.getTenantId());
MDC.put(MDC_MEMBERSHIP_ID, authentication.getMembershipId());
```

`finally` 블록의 `MDC.remove(...)`에도 `membershipId` 제거를 추가해야 함 (스레드 재사용 오염 방지).

**RAG 서버 호출 시 전파 (신규)** — 현재 RAG 호출부에 이 로직이 없음. 사용 중인 HTTP 클라이언트에 인터셉터 추가:

```java
// RAG 호출용 RestTemplate 인터셉터 (신규)
public class TraceIdPropagationInterceptor implements ClientHttpRequestInterceptor {
    @Override
    public ClientHttpResponse intercept(HttpRequest request, byte[] body,
                                         ClientHttpRequestExecution execution) throws IOException {
        String traceId = MDC.get("traceId");
        if (traceId != null) {
            request.getHeaders().add("X-Trace-Id", traceId);
            request.getHeaders().add("X-Tenant-Id", MDC.get("tenantId"));
            request.getHeaders().add("X-Membership-Id", MDC.get("membershipId"));
        }
        return execution.execute(request, body);
    }
}
```

**JSON 구조화 로그:** Spring Boot 4.x는 `logging.structured.format.console: logstash` 설정만으로 JSON 로그를 네이티브 지원. logstash-logback-encoder를 별도로 추가할 필요 없이, MDC에 넣은 필드가 자동으로 JSON 필드에 포함되는지 실제 출력 한 번 찍어보고 4번 스키마와 맞는지 검증 필요.

> ⚠️ WebFlux(리액티브)로 RAG를 비동기 호출한다면 MDC는 스레드 로컬이라 그대로 전파되지 않음 — Reactor Context + context-propagation 라이브러리 필요. MVC(서블릿, blocking) 기반이면 위 방식으로 충분.

### RAG — LangChain (Python)

LangChain을 감싸는 API 서버(FastAPI 등)에서 미들웨어로 헤더의 traceId를 받아 `contextvars`에 저장 → Python logging의 커스텀 Filter/Formatter로 모든 로그에 자동 삽입.

LangChain 자체 기능 활용: `.invoke()`/`.stream()` 호출 시 `config={"metadata": {"traceId": ...}}`로 넘기면, 커스텀 `BaseCallbackHandler`에서 체인/리트리버/LLM 호출 각 단계마다 이 값을 그대로 로그에 남길 수 있음.

```python
# middleware.py (FastAPI)
import contextvars, uuid
trace_id_ctx = contextvars.ContextVar("traceId", default=None)

@app.middleware("http")
async def trace_id_middleware(request: Request, call_next):
    traceId = request.headers.get("x-trace-id") or str(uuid.uuid4())
    trace_id_ctx.set(traceId)
    response = await call_next(request)
    response.headers["X-Trace-Id"] = traceId
    return response

# callback_handler.py — LangChain 단계별 로깅
class TraceLoggingHandler(BaseCallbackHandler):
    def on_retriever_end(self, documents, **kwargs):
        logger.info({
            "traceId": kwargs["metadata"].get("traceId"),
            "service": "rag",
            "message": "retrieval completed",
            "meta": {"retrievedDocsCount": len(documents)}
        })

    def on_llm_end(self, response, **kwargs):
        logger.info({
            "traceId": kwargs["metadata"].get("traceId"),
            "service": "rag",
            "message": "llm call completed",
            "meta": {"tokenUsage": response.llm_output.get("token_usage")}
        })

# 호출부
chain.invoke(
    {"question": q},
    config={"metadata": {"traceId": trace_id_ctx.get()}, "callbacks": [TraceLoggingHandler()]}
)
```

> ⚠️ **멀티 테넌트 격리 (로깅과 별개의 중요 이슈):** RAG가 벡터 검색을 할 때, 검증된 `tenantId`로 검색 범위를 반드시 스코핑해야 함. 이걸 빠뜨리면 다른 테넌트의 문서가 검색 결과에 섞여 나오는 심각한 데이터 누출로 이어짐. 이 문서의 범위(로깅)는 아니지만 RAG 구현 시 반드시 별도로 확인 필요.

---

## 6. 로그 수집/저장 파이프라인 — 최종 제안: Loki + S3

후보를 검토한 결과([10~12번 상세 비교](#10-저장소-선택--왜-elk가-아니라-loki인가)), 이 프로젝트 규모·비용·요구사항(장애 시 traceId로 즉시 통합 조회)에는 **Grafana Loki + S3 조합**이 가장 적합하다고 결론 내렸습니다.

| 스택 | 특징 | 채택 여부 |
|---|---|---|
| Loki + S3 | 가볍고 저렴, S3를 1차 저장소로 사용 가능, Grafana 조회 UI | **채택** |
| ELK/EFK (Elasticsearch) | 검색/집계 강력하지만 S3를 1차 저장소로 못 씀, 운영 부담 큼 | 제외 |
| Datadog / New Relic 등 SaaS | 구축 빠르고 분산 트레이싱까지 지원하지만 비용 부담 | 트래픽 커지면 재검토 |
| CloudWatch Logs Insights | 인프라 불필요하지만 조회할 때마다 과금되어 온콜 워크플로우엔 불리 | 제외 |

**공통적으로 필요한 것:**

각 서버가 stdout으로 JSON 로그를 찍으면, 로그 수집 에이전트(Promtail/Grafana Alloy 등)가 이를 수집해서 중앙 저장소(Loki)로 전송. 로그 저장소에서 `traceId` 필드에 인덱스를 걸어두면 검색이 빨라짐.

---

## 7. traceId로 한 번에 조회하는 방법

**전제:** 3개 서버 로그가 전부 같은 스키마로 같은 저장소(Loki)에 쌓여 있어야 함.

### 방법 1 — Grafana Explore (Loki 채택 시, 바로 가능)

```logql
{service=~"frontend|backend|rag"} | json | traceId="a1b2c3d4-..."
```

timestamp 오름차순으로 보면 `frontend → backend → rag` 순서로 한 화면에 시간순으로 나옴. 이 쿼리를 대시보드/즐겨찾기로 저장해두면, 다음부턴 traceId만 바꿔 넣고 바로 조회 가능.

### 방법 2 — 내부 조회 도구 (선택)

검색창에 traceId만 입력하면 Loki API를 호출해 정리된 타임라인을 보여주는 간단한 사내 페이지를 만들어두면, 비개발 직군(CS, PM 등)도 LogQL 문법 몰라도 장애 추적 가능.

> 위 방법들은 로그를 시간순으로 "나열"해주는 것이지, 시각적으로 막대(waterfall)로 보여주는 건 아님. Gantt 차트처럼 보고 싶다면 [9번 OpenTelemetry 전환](#9-향후-확장-방향) 필요.

**멀티 테넌트 조회:** 특정 고객이 "이상하다"고 문의했는데 traceId를 모르는 상황 → `tenantId`로 먼저 필터링해서 해당 테넌트의 최근 로그를 쭉 보고, 문제로 보이는 요청의 traceId를 찾아 다시 좁혀 들어가는 2단계 조회 권장:

```logql
{service=~"frontend|backend|rag"} | json | tenantId="t_5821"
```

---

## 8. 로그를 적재한 다음 할 일

1. **필드 매핑 정리:** `traceId`, `service`, `level`은 label/keyword로 명시적 매핑. 안 해두면 나중에 검색이 느려지거나 집계가 깨짐 ([11번 Loki 주의사항](#11-loki-구축-방법-s3-기반) 참고)
2. **기본 대시보드 구성:** 서비스별 요청 수/에러율/p95 latency 패널부터 만들고, 7번의 traceId 쿼리를 팀에 공유
3. **알림 연결:** 에러율 급증, latency 임계치 초과 시 Slack 알림 — 메시지에 대표 traceId 몇 개를 같이 보내주면 바로 클릭해서 원인 조회 가능
4. **보존 정책 설정:** ERROR는 90일, INFO는 14일, DEBUG는 3일 후 자동 삭제
5. **접근 권한 분리:** `userId`, 요청 본문 등 개인정보 포함 로그는 접근 제한. 멀티 테넌트 환경이면 `tenantId` 단위 접근 제한도 추가
6. **로그량 조절:** RAG 쪽은 LLM 호출 로그가 금방 커짐 — 프로덕션은 INFO 이상만, DEBUG는 필요할 때만 임시로 켜는 정책 권장
7. **테넌트 단위 로그 삭제(퍼지) 경로 마련:** 계약 종료 또는 데이터 삭제 요청 시 시간 기반 보존 정책만으로는 대응이 안 됨. `tenantId` 기준으로 특정 테넌트의 로그만 즉시 삭제할 수 있는 절차(스크립트/쿼리)를 미리 준비
8. **온콜 런북 작성:** "알림 수신 → traceId 확인 → Explore에서 조회 → 실패/지연 구간 특정" 흐름을 팀 문서화. 특정 고객사발 이슈라면 7번의 `tenantId` 2단계 조회 절차도 포함

---

## 9. 향후 확장 방향

지금 설계한 traceId 방식은 사실상 "간단한 분산 트레이싱"입니다. 서버가 더 늘어나거나 구간별 세부 분석이 필요해지면 **OpenTelemetry(OTel)** 표준으로 전환하는 것을 권장합니다.

- `traceId` → OTel의 `traceId`로 이름 변경 없이 그대로 승격 가능 (기존 네이밍을 유지하기로 한 이유 중 하나 — OTel 표준 필드명과도 일치)
- 서버 내부 처리 단계마다 `spanId`를 추가하면 "어느 함수/DB 쿼리가 오래 걸렸는지"까지 자동으로 시각화됨 (Jaeger, Tempo 등과 연동)
- `tenantId`/`membershipId`는 OTel의 resource attribute 또는 baggage로 붙이면, 트레이스 화면에서도 "이 테넌트의 요청만" 필터링 가능
- 로그 목록이 아니라 실제 waterfall/Gantt 뷰로 각 서비스 구간이 막대로 보이는 화면을 원한다면 이 단계가 필요

지금 단계에서는 과설계일 수 있으므로, 먼저 traceId 기반으로 구축하고 필요해지면 OTel SDK로 마이그레이션하는 것을 추천.

---

## 10. 저장소 선택 — 왜 ELK가 아니라 Loki인가

**Elasticsearch(ELK)의 제약:**

- Elasticsearch는 Lucene 기반이라 검색/색인을 로컬 디스크(SSD)에서 하도록 설계됨 — S3를 1차 저장소로 쓸 수 없음
- 예외적으로 "searchable snapshots/frozen tier" 기능으로 오래된 데이터를 S3에서 조회할 수 있지만, 유료 라이선스 기능이고 최신 데이터는 여전히 로컬 디스크가 필요

**S3 중심으로 갈 때 현실적인 두 선택지:**

| 방식 | 특징 |
|---|---|
| **Grafana Loki** | 애초에 로그 청크(chunk)를 S3에 저장하도록 설계됨. 인덱스는 아주 가벼운 메타데이터만 유지. "S3에만 저장 + 인스턴스 부담 최소화"에 잘 맞음. traceId 통합 조회도 LogQL로 가능 |
| S3 적재 + Athena/Glue 조회 | 로그를 그냥 JSON/Parquet로 S3에 쌓고 AWS Athena로 SQL 조회. 인스턴스 자체가 아예 필요 없고 매우 저렴하지만, 쿼리 지연이 초 단위라 온콜 상황에서 즉시 traceId 조회하기엔 느림 |

**결론:** 지금 우리 목적(장애 시 traceId로 즉시 통합 조회)에는 **Loki + S3 조합**이 "S3로만 저장"이라는 요구와 실시간 조회 요구를 동시에 만족시키는 현실적인 선택.

---

## 11. Loki 구축 방법 (S3 기반)

**핵심 구성 요소 3개:**

1. **Loki:** 로그 저장 + 쿼리 엔진
2. **Promtail (또는 최신 대안 Grafana Alloy):** 각 서버의 로그를 수집해 Loki로 전송하는 에이전트
3. **Grafana:** LogQL로 조회하는 UI

### A. 매니지드 — 인스턴스 없이

Grafana Cloud 사용 (Loki + Grafana를 통째로 관리형 제공, 무료 티어 있음). 각 서버에 에이전트(Promtail/Alloy)만 설치해서 Grafana Cloud로 로그를 보내면 끝.

### B. 셀프호스팅 (S3 백엔드)

지금 규모면 Loki를 **모놀리식 모드(single binary)**로 인스턴스 1대에 띄우는 것으로 충분.

**1) 인스턴스 1대:** Loki + Grafana를 Docker Compose로 같이 띄움. Loki는 데이터를 로컬이 아니라 S3로 흘려보내는 구조라 사양 부담이 적음 (2 vCPU / 4GB 정도로 시작 가능).

**2) Loki 설정에서 S3를 스토리지로 지정 (index·chunk 모두 S3에 저장하는 TSDB 방식):**

```yaml
# loki-config.yaml
schema_config:
  configs:
    - from: 2024-01-01
      store: tsdb
      object_store: s3
      schema: v13
      index:
        prefix: index_
        period: 24h

storage_config:
  aws:
    s3: s3://ap-northeast-2/your-log-bucket
    region: ap-northeast-2
  tsdb_shipper:
    active_index_directory: /loki/index
    cache_location: /loki/index_cache
```

**3) 각 서버(백엔드/RAG)에 Promtail 설치해서 로그를 Loki로 전송 (백엔드 예시):**

```yaml
# promtail-config.yaml
clients:
  - url: http://<loki-instance>:3100/loki/api/v1/push

scrape_configs:
  - job_name: backend
    static_configs:
      - targets: [localhost]
        labels:
          service: backend
          __path__: /var/log/app/*.log
```

**4)** Grafana에 Loki를 데이터소스로 연결, Explore에서 LogQL로 조회 + traceId 조회 쿼리를 대시보드에 저장/공유.

### ⚠️ 주의: traceId는 절대 label로 넣지 말 것

Loki는 `service`, `level`처럼 값의 종류가 적은 필드만 "label"로 색인합니다. `traceId`처럼 매 요청마다 값이 달라지는(카디널리티 높은) 필드를 label로 넣으면 내부 스트림이 폭발적으로 늘어나서 성능이 급격히 나빠집니다.

`traceId`는 JSON 로그 라인 안의 필드로만 두고, 조회할 때 `| json | traceId="..."` 필터로 걸러야 합니다.

`tenantId`도 기본은 JSON 필드로만 두는 걸 권장합니다. 다만 테넌트 수가 많지 않고(수십~수백 개 수준) "특정 테넌트만 필터링해서 보는" 대시보드가 자주 필요하다면 label로 승격하는 것도 고려할 만합니다. 테넌트가 수천 개 이상으로 많다면 절대 label로 넣지 말고 JSON 필드로만 유지. `membershipId`는 항상 JSON 필드로만 둡니다.

### 프론트엔드(React)는 Promtail을 못 씀

Promtail은 서버/호스트에 데몬으로 설치해서 그 서버의 로그 파일(디스크)을 감시하는 방식입니다. React는 사용자 브라우저에서 실행되는 클라이언트 코드라 로그 파일도, 데몬을 설치할 서버도 없습니다. Promtail은 Backend와 RAG 서버에만 설치.

**프론트엔드 로그는 다음 중 하나로 우회:**

| 방식 | 설명 |
|---|---|
| **백엔드 경유 (권장)** | React에서 `/api/logs` 엔드포인트로 로그를 전송 → Spring Boot가 이걸 받아서 자기 로그 포맷(`service: frontend`)으로 찍음 → 백엔드에 이미 설치된 Promtail이 같이 수집. 새 인프라 필요 없음 |
| Loki push API 직접 호출 | 브라우저에서 POST `/loki/api/v1/push`로 바로 전송 가능은 하지만, Loki 엔드포인트를 인터넷에 열어야 해서 인증/CORS/어뷰징 이슈가 생김 — 권장 안 함 |
| Grafana Faro | Grafana가 만든 브라우저 전용 RUM 에이전트. 우리가 이미 Grafana/Loki 스택이라 궁합이 좋음 — 나중에 프론트 모니터링을 더 본격적으로 하고 싶을 때 고려 |

지금 단계에서는 **백엔드 경유 방식**이 제일 간단합니다 — 5번에서 이미 설계한 방식 그대로.

**정리:**

- 빠르게 시작하고 싶으면: Grafana Cloud (인스턴스 없음)
- 직접 관리하고 싶으면: 인스턴스 1대(Loki + Grafana, 모놀리식 모드) + S3 버킷 + Backend/RAG 서버 2곳에 Promtail 설치, 프론트는 백엔드 경유

---

## 12. 비용 비교 — CloudWatch Logs vs Grafana(Loki)

> 가정: 월 로그량 300GB, 보존 30일. 가격은 2026년 기준 미국 리전 공개 요율 기준이며, 실제 리전/환율에 따라 달라질 수 있음.

| 항목 | AWS CloudWatch Logs | Grafana Cloud (관리형) | 자체 구축 Loki + S3 |
|---|---|---|---|
| 적재(ingestion) | $0.50/GB (Standard) · $0.25/GB (Infrequent Access) | 월 50GB 무료, 초과분 $0.45/GB | 별도 과금 없음 (S3 저장 비용에 포함) |
| 저장 | $0.03/GB-월 | $0.10/GB (보존) | S3 Standard 기준 약 $0.023/GB-월 |
| 조회(쿼리) | 스캔한 GB당 $0.005 — **조회할 때마다 과금** | 플랜에 포함, 별도 과금 없음 | 별도 과금 없음 (인스턴스 컴퓨팅 비용에 포함) |
| 인스턴스/인프라 | 없음 (완전 관리형) | 없음 (완전 관리형) | EC2 등 인스턴스 비용 별도 (예: 소형 인스턴스 월 $30~50) |
| **예시 월 비용** | **약 $150~190** | **약 $140** | **약 $40~60** |

**핵심 차이:** CloudWatch Logs Insights는 조회할 때마다 스캔한 데이터량만큼 과금됩니다. 온콜 때마다 traceId로 반복 조회하는 워크플로우에서는 조회가 잦아질수록 비용이 늘어납니다. Grafana Cloud와 자체 구축 Loki 둘 다 조회 자체는 별도 과금이 없음.

**자체 구축 Loki + S3가 가장 저렴합니다** — 순수 인프라 비용(인스턴스 + S3)만 내기 때문. 트래픽이 커질수록 이 격차는 더 벌어짐.

> 멀티 테넌트 관점: 전체 로그량은 테넌트별 사용량 편차에 크게 좌우됩니다 (특히 RAG는 헤비 유저 테넌트가 로그량을 확 끌어올릴 수 있음). Grafana에서 `sum by (tenantId) (...)` 형태로 테넌트별 로그량을 주기적으로 확인해두면 비용 급증의 원인 파악과 이상 트래픽 탐지에 모두 도움이 됩니다.

---

## 13. 결정이 필요한 사항 (회의 안건)

| # | 결정 사항 | 제안 | 비고 |
|---|---|---|---|
| 1 | ID 네이밍 | 기존 `traceId`/`X-Trace-Id` 유지 | 프론트가 이미 응답 헤더 `X-Trace-Id`를 참고하고 있는지 확인 필요 |
| 2 | 로그 저장 스택 | Loki + S3 | ELK 대비 비용/S3 적합성 우위 (10~12번) |
| 3 | 운영 방식 | 초기: Grafana Cloud(무료 티어) → 트래픽 증가 시 자체 구축(인스턴스 1대) 전환 | 인프라 담당 인력 유무에 따라 순서 조정 가능 |
| 4 | `tenantId` label 승격 여부 | 테넌트 수 확인 후 결정 (수십~수백 개면 label 고려, 그 이상이면 JSON 필드 유지) | 11번 참고 |
| 5 | 프론트 로그 전송 방식 | 백엔드 경유(`/api/logs`) | Grafana Faro는 추후 고도화 옵션으로 보류 |
| 6 | 구현 우선순위/담당자 | 14번 체크리스트 기준 | 이번 스프린트 vs 다음 스프린트 분리 논의 필요 |

---

## 14. 최소 구현 체크리스트

- [ ] **Backend:** `JwtAuthenticationFilter`가 요청 헤더 `X-Trace-Id`를 이어받도록 수정(현재는 무조건 재생성), `membershipId`를 MDC에 추가, 공통 로그 스키마 적용
- [ ] **Backend:** RAG 호출 클라이언트에 `X-Trace-Id`/`X-Tenant-Id`/`X-Membership-Id` 전파 인터셉터 추가 (신규)
- [ ] **Frontend:** `traceId`, `tenantId`, `membershipId` 헤더 전달 + 자체 로그 기록, `/api/logs`로 백엔드 경유 전송
- [ ] **RAG:** 동일한 미들웨어 패턴 적용 + 검증된 `tenantId`로 벡터 검색 범위 스코핑 (데이터 누출 방지), 단계별 latency 기록
- [ ] **Loki + S3 버킷 구축** (또는 Grafana Cloud), 서버 2곳(Backend/RAG)에 Promtail/Alloy 설치
- [ ] **Grafana**에서 `traceId` / `tenantId` 조회용 LogQL 저장/공유
- [ ] **기본 알림** (에러율, latency) 설정
- [ ] **보존 정책, 접근 권한 설정** + 테넌트 단위 로그 삭제(퍼지) 절차 마련
- [ ] **온콜 런북 작성** (`tenantId` 기반 조회 절차 포함)

---

## 15. 멀티 테넌트가 전체 설계에 미치는 영향 정리

| 영역 | 영향 |
|---|---|
| 로그 스키마 (4번) | `tenantId`, `membershipId` 필드 추가, traceId와 동일하게 전 서버 전파 |
| 신뢰 경계 (3번) | 헤더 값을 그대로 믿지 않고 Backend가 JWT 검증한 값을 기준으로 삼아야 함 (`tenantId`는 이미 반영됨) |
| RAG 검색 (5번) | 벡터 검색을 `tenantId`로 스코핑하지 않으면 테넌트 간 데이터 누출 위험 — 로깅과 별개로 반드시 확인 필요 |
| Loki 저장 구조 (11번) | `tenantId`를 label로 쓸지 JSON 필드로만 둘지는 테넌트 수에 따라 결정 (`membershipId`는 항상 JSON 필드) |
| 조회 워크플로우 (7번) | `traceId`를 모르는 문의 대응을 위해 `tenantId`로 먼저 좁히는 2단계 조회 흐름 추가 |
| 접근 권한 (8번) | 테넌트 단위 로그 접근 제한, 테넌트 단위 삭제(퍼지) 절차 필요 |
| 비용 (12번) | 테넌트별 사용량 편차가 전체 로그량/비용에 영향 — 테넌트별 로그량 모니터링 권장 |
| 향후 OTel 확장 (9번) | `tenantId`/`membershipId`를 OTel resource attribute/baggage로 이어서 붙이면 트레이싱에서도 동일하게 필터링 가능 |

멀티 테넌트 구조는 단순히 로그에 필드 두 개를 추가하는 것을 넘어서 신뢰 경계(누가 이 값을 검증하는가), 데이터 접근 스코핑(RAG 검색), 접근 권한, 삭제 정책까지 설계 전반에 걸쳐 영향을 줍니다.
