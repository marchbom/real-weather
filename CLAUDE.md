# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev       # 개발 서버 실행
npm run build     # 타입 체크 + 프로덕션 빌드 (tsc -b && vite build)
npm run lint      # ESLint 실행
npm run preview   # 프로덕션 빌드 미리보기
```

테스트 설정 없음.

## 환경 변수

`.env` 파일에 아래 두 값이 있어야 앱이 동작함:

```
VITE_OPENWEATHER_API_KEY=
VITE_KAKAO_REST_API_KEY=
```

## 아키텍처: FSD (Feature-Sliced Design)

레이어 간 의존성 방향은 단방향: `app → pages → widgets → features → entities → shared`  
상위 레이어가 하위 레이어를 import할 수 있지만, 역방향은 금지.

```
src/
├── app/        # 라우팅(App.tsx), 전역 Zustand 스토어
├── pages/      # 라우트 단위 페이지 컴포넌트
├── widgets/    # 여러 feature를 조합하는 복합 UI 블록
├── features/   # 사용자 기능 단위 (fetch-weather, favorites 등)
├── entities/   # 비즈니스 엔티티 (weather, location, address)
└── shared/     # API 클라이언트, 유틸, 상수, 공통 UI
```

경로 alias: `@` = `src/` (예: `import { foo } from "@/shared/lib/utils"`)

## 상태 관리 분리 원칙

- **Zustand** (`app/store/`): 클라이언트 전역 상태만. 현재는 배경 이미지(`useWeatherStore`), 즐겨찾기(`useFavoritesStore`).
- **TanStack Query**: 서버 상태 전담. staleTime 10분, retry false가 기본값.

## API 클라이언트

`shared/api/axiosInstance.ts`에 세 개의 Axios 인스턴스가 정의됨:

| 인스턴스 | 용도 |
|---|---|
| `axiosInstance` | OpenWeatherMap One Call API |
| `geocodingReverseAxios` | 좌표 → 주소 변환 (OWM Geocoding) |
| `kakaoAxios` | 주소 검색 (Kakao Geocoding API) |

## 주요 패턴

- **React Compiler** 활성화 (`babel-plugin-react-compiler`). 수동 메모이제이션(`useMemo`, `useCallback`) 추가 시 컴파일러와 충돌 가능성 있음.
- **Lazy loading**: favorites 관련 페이지 4개는 `lazy()`로 분리. 새 페이지 추가 시 동일하게 처리.
- **대용량 JSON 동적 import**: `korea_districts.json`은 필요할 때만 로드. 새 대용량 데이터 파일도 동적 import 사용.
- **날씨 배경**: `entities/weather/lib/getWeatherBackground.ts`에서 날씨 `main` 값을 배경 이미지 URL로 변환. Zustand로 전역 관리.
