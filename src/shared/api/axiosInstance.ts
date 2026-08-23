import axios, { type AxiosInstance } from "axios";
import {
  API_BASE_URL,
  GEO_REVERSE_URL,
  KAKAO_GEOCODE_URL,
  KAKAO_REST_API_KEY,
} from "../config/env";
import { ERROR_MESSAGES } from "../constants/errorMessage";
import { logger } from "../lib/logger";

const startTimes = new WeakMap<object, number>();
const traceIds = new WeakMap<object, string>();

function attachInterceptors(instance: AxiosInstance) {
  instance.interceptors.request.use((config) => {
    const traceId = crypto.randomUUID();
    startTimes.set(config, Date.now());
    traceIds.set(config, traceId);
    return config;
  });

  instance.interceptors.response.use(
    (response) => {
      const traceId = (traceIds.get(response.config) ?? crypto.randomUUID()) as ReturnType<typeof crypto.randomUUID>;
      const durationMs = Date.now() - (startTimes.get(response.config) ?? Date.now());
      logger.info("API request", {
        traceId,
        endpoint: response.config.url,
        method: response.config.method?.toUpperCase(),
        statusCode: response.status,
        durationMs,
      }, traceId);
      return response;
    },
    (error) => {
      const config = error.config ?? {};
      const traceId = (traceIds.get(config) ?? crypto.randomUUID()) as ReturnType<typeof crypto.randomUUID>;
      const durationMs = Date.now() - (startTimes.get(config) ?? Date.now());
      logger.error("API error", {
        traceId,
        endpoint: config.url,
        method: config.method?.toUpperCase(),
        statusCode: error.response?.status,
        durationMs,
        error: error.message,
      }, traceId);
      return Promise.reject(error);
    },
  );
}

// 날씨 API
export const axiosInstance = axios.create({
  baseURL: API_BASE_URL,
});

// Reverse Geocoding: 좌표(lat/lon) -> 주소
export const geocodingReverseAxios = axios.create({
  baseURL: GEO_REVERSE_URL,
});

if (!KAKAO_REST_API_KEY) {
  throw new Error(ERROR_MESSAGES.LOCATION.KAKAO_API_ERROR);
}

export const kakaoAxios = axios.create({
  baseURL: KAKAO_GEOCODE_URL,
  headers: {
    Authorization: `KakaoAK ${KAKAO_REST_API_KEY}`,
  },
});

attachInterceptors(axiosInstance);
attachInterceptors(geocodingReverseAxios);
attachInterceptors(kakaoAxios);
