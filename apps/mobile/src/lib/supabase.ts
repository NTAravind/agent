import 'react-native-url-polyfill/auto';
import './polyfills';

import { Platform } from 'react-native';
import { createClient } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';

/**
 * A fetch wrapper that strips newline characters (0x0a / 0x0d) from every
 * Authorization header value before the request is sent.
 *
 * OkHttp (the native HTTP stack on Android) throws
 *   java.lang.IllegalArgumentException: Unexpected char 0x0a at <pos> in header value
 * if the value contains any control character. Supabase JWTs retrieved from
 * SecureStore can carry a trailing newline on Android preview/production builds,
 * and the Supabase JS SDK sends those tokens in its own internal auth requests
 * (token refresh, getUser, etc.) — requests that bypass our custom apiFetch
 * helpers. Intercepting at the fetch level fixes every call site at once.
 */
function sanitizingFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (init?.headers) {
    const sanitized: Record<string, string> = {};
    const src =
      init.headers instanceof Headers
        ? Object.fromEntries((init.headers as Headers).entries())
        : Array.isArray(init.headers)
          ? Object.fromEntries(init.headers as [string, string][])
          : (init.headers as Record<string, string>);

    for (const [key, value] of Object.entries(src)) {
      sanitized[key] =
        key.toLowerCase() === 'authorization'
          ? value.replace(/[\r\n]/g, '')
          : value;
    }
    init = { ...init, headers: sanitized };
  }
  return globalThis.fetch(input as RequestInfo, init);
}

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL ?? 'https://placeholder.supabase.co';
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? 'placeholder-anon-key';

export const isSupabaseConfigured = Boolean(
  process.env.EXPO_PUBLIC_SUPABASE_URL && process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY
);

const createStorageAdapter = () => {
  if (Platform.OS === 'web') {
    return {
      getItem: (name: string) => {
        if (typeof window !== 'undefined' && window.localStorage) {
          return Promise.resolve(window.localStorage.getItem(name));
        }
        return Promise.resolve(null);
      },
      setItem: (name: string, value: string) => {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(name, value);
        }
        return Promise.resolve();
      },
      removeItem: (name: string) => {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.removeItem(name);
        }
        return Promise.resolve();
      },
    };
  }

  if (Platform.OS === 'ios' || Platform.OS === 'android') {
    return {
      getItem: (name: string) => SecureStore.getItemAsync(name),
      setItem: (name: string, value: string) => SecureStore.setItemAsync(name, value),
      removeItem: (name: string) => SecureStore.deleteItemAsync(name),
    };
  }

  return {
    getItem: () => Promise.resolve(null),
    setItem: () => Promise.resolve(),
    removeItem: () => Promise.resolve(),
  };
};

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: createStorageAdapter(),
    flowType: 'pkce',
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
  global: {
    // Sanitize Authorization headers on every request the Supabase SDK makes
    // internally (token refresh, getUser, PostgREST, etc.).
    fetch: sanitizingFetch,
  },
});
