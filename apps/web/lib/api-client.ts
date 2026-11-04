import { getSupabaseClient } from '@healthiva/supabase';

export interface ApiFetchOptions extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string> | Headers;
  token?: string | null;
}

export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  status: number;
  fieldErrors?: Record<string, string>;
  [key: string]: any;
}

/**
 * Resolves an active, verified Supabase access token in the browser.
 * - Handles initial hydration delay on page load / hard reload (bounded to max 100ms).
 * - Checks expiration and refreshes the token if expired or near expiry.
 * - Fails cleanly with null if no session exists or refresh fails.
 */
export async function getClientAccessToken(): Promise<string | null> {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const supabase = getSupabaseClient();
    let session = (await supabase.auth.getSession()).data?.session;

    // Bounded check for initial hydration on fresh reload (up to 2 attempts, 50ms each)
    if (!session?.access_token) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        session = (await supabase.auth.getSession()).data?.session;
        if (session?.access_token) break;
      }
    }

    if (!session?.access_token) {
      return null;
    }

    // If token is expired or within 60s of expiring, proactively refresh
    const expiresAtSec = session.expires_at;
    if (expiresAtSec && (expiresAtSec * 1000 - Date.now() < 60000)) {
      const refreshRes = await supabase.auth.refreshSession();
      if (refreshRes.data?.session?.access_token) {
        return refreshRes.data.session.access_token;
      }
    }

    return session.access_token;
  } catch (err) {
    console.warn('[getClientAccessToken] Error resolving session:', err);
    return null;
  }
}

/**
 * Universal authenticated fetch helper for Healthiva frontend.
 * - Injects 'Authorization: Bearer <token>' header automatically (or uses explicit options.token if supplied).
 * - Leaves FormData headers untouched so browser handles multipart boundary.
 * - Sets 'Content-Type: application/json' for non-FormData payloads when not already set.
 * - Never blindly retries mutations (financial safety & idempotency invariant).
 * - Handles non-JSON error responses gracefully without crashing.
 * - Returns structured ApiResponse<T> matching Healthiva API standards.
 */
export async function apiFetch<T = any>(
  url: string,
  options: ApiFetchOptions = {}
): Promise<ApiResponse<T>> {
  // 1. Resolve access token
  let token = options.token;
  if (!token) {
    token = await getClientAccessToken();
  }

  if (!token) {
    return {
      success: false,
      error: 'Authentication session expired or not found. Please log in again.',
      code: 'SESSION_EXPIRED',
      status: 401,
    };
  }

  // 2. Prepare headers
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headersInit = options.headers;
  const headers: Record<string, string> = {};

  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      headers[key] = value;
    });
  } else if (headersInit && typeof headersInit === 'object') {
    Object.assign(headers, headersInit);
  }

  headers['Authorization'] = `Bearer ${token}`;

  if (!isFormData && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  // 3. Execute HTTP request
  try {
    const res = await fetch(url, {
      ...options,
      headers,
    });

    // 4. Parse response safely
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const payload = await res.json().catch(() => ({}));
      return {
        ...payload,
        status: res.status,
        success: Boolean(payload.success ?? (res.ok && res.status < 400)),
        error: payload.error || (!res.ok ? `Request failed with status ${res.status}` : undefined),
      };
    } else {
      const text = await res.text().catch(() => '');
      if (res.ok) {
        return {
          success: true,
          data: text as unknown as T,
          status: res.status,
        };
      } else {
        return {
          success: false,
          error: text || `Request failed with HTTP status ${res.status}`,
          code: res.status === 401 ? 'UNAUTHORIZED' : 'REQUEST_FAILED',
          status: res.status,
        };
      }
    }
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Network error occurred while contacting the server.',
      code: 'NETWORK_ERROR',
      status: 0,
    };
  }
}
