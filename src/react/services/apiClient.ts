import axios from 'axios';
import { toast } from 'react-toastify';
import { getToken, setToken, removeToken } from './tokenStore';

declare module 'axios' {
    interface AxiosRequestConfig {
        skipAuthAlert?: boolean;
    }
    interface InternalAxiosRequestConfig {
        skipAuthAlert?: boolean;
    }
}

/**
 * В dev с Vite-прокси `/api` запросы должны идти на тот же host, что и страница.
 * Иначе при открытии `localhost:5173` и `VITE_API_MAIN=http://127.0.0.1:5173` браузер
 * видит cross-origin (localhost ≠ 127.0.0.1) и показывает «CORS error».
 */
function getApiBaseURL(): string {
    const mainRaw = import.meta.env.VITE_API_MAIN as string | undefined;
    const main = (mainRaw ?? '').trim();

    if (!main || main.toLowerCase() === 'auto') {
        return `${window.location.origin}/api/`;
    }

    const normalized = main.replace(/\/+$/, '') + '/';
    return new URL('api/', normalized).toString();
}

const baseURL = getApiBaseURL();

const apiClient = axios.create({
    baseURL,
    withCredentials: true,
    headers: {
        'Content-Type': 'application/json',
    },
});

let onRefreshFailedCallback: (() => void) | null = null;

export const setOnRefreshFailed = (callback: () => void) => {
    onRefreshFailedCallback = callback;
};

let onClearCacheCallback: (() => void) | null = null;

export const setOnClearCache = (callback: () => void) => {
    onClearCacheCallback = callback;
};

apiClient.interceptors.request.use(
    (config) => {
        const token = getToken();
        if (token) {
            config.headers.Authorization = `Bearer ${token}`;
        }
        return config;
    },
    (error) => {
        return Promise.reject(error);
    }
);

let isRefreshing = false;
let failedQueue: { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }[] = [];
let hasInvalidatedCache = false;

const processQueue = (error: unknown, token: string | null = null) => {
    failedQueue.forEach((prom) => {
        if (error) {
            prom.reject(error);
        } else {
            prom.resolve(token);
        }
    });

    failedQueue = [];
};

apiClient.interceptors.response.use(
    (response) => {
        return response;
    },
    async (error) => {
        const originalRequest = error.config;

        if (error?.config?.url?.includes('/auth/refresh')) {
            removeToken();
            return Promise.reject(error);
        }

        if (error?.response?.status === 401 && !originalRequest._retry) {
            if (isRefreshing) {
                return new Promise(function (resolve, reject) {
                    failedQueue.push({ resolve, reject });
                })
                    .then((token) => {
                        originalRequest.headers.Authorization = 'Bearer ' + token;
                        return axios(originalRequest);
                    })
                    .catch((err) => {
                        return Promise.reject(err);
                    });
            }

            originalRequest._retry = true;
            isRefreshing = true;

            try {
                const response = await axios.post(
                    new URL('auth/refresh', baseURL).toString(),
                    {},
                    { withCredentials: true },
                );
                
                const accessToken = response.data.accessToken;
                setToken(accessToken);
                apiClient.defaults.headers.common.Authorization = 'Bearer ' + accessToken;
                originalRequest.headers.Authorization = 'Bearer ' + accessToken;
                processQueue(null, accessToken);
                return apiClient(originalRequest);
            } catch (refreshError) {
                processQueue(refreshError, null);
                removeToken();
                
                if (!hasInvalidatedCache) {
                    hasInvalidatedCache = true;
                    
                    if (!originalRequest.skipAuthAlert) {
                        toast.error('Для выполнения действия войдите в систему.');
                    }
                    
                    if (onRefreshFailedCallback) {
                        onRefreshFailedCallback();
                    }
                    
                    if (onClearCacheCallback) {
                        onClearCacheCallback();
                    }
                    
                    setTimeout(() => {
                        hasInvalidatedCache = false;
                    }, 2000);
                }
                
                return Promise.reject(refreshError);
            } finally {
                isRefreshing = false;
            }
        }

        return Promise.reject(error);
    }
);

export default apiClient;
