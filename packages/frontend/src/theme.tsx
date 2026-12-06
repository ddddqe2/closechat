/*
 * Theme selection shared by every page. The Fluent theme object and the document
 * color-scheme change together so native controls and scrollbars match the surface.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { MotionBehaviourProvider } from '@fluentui/react-motion';
import { prefersReducedMotion } from './motion.tsx';
import { installSurfaceOrigin } from './surface-motion.tsx';
import { FluentProvider, webDarkTheme, webLightTheme, type Theme } from '@fluentui/react-components';

export type ThemeMode = 'light' | 'dark' | 'system';

const storageKey = 'closechat.theme';

function prefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function readMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch { /* Storage can be unavailable in private mode; the system default still applies. */ }
  return 'system';
}

interface ThemeContextValue {
  mode: ThemeMode;
  isDark: boolean;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextValue>({ mode: 'system', isDark: false, setMode: () => undefined });

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readMode);
  const [systemDark, setSystemDark] = useState(prefersDark);

  const [reduceMotion, setReduceMotion] = useState(prefersReducedMotion);

  useEffect(() => installSurfaceOrigin(), []);
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduceMotion(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemDark(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const isDark = mode === 'dark' || (mode === 'system' && systemDark);

  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  }, [isDark]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    try { localStorage.setItem(storageKey, next); } catch { /* A blocked storage keeps the choice for this session only. */ }
  }, []);

  const value = useMemo(() => ({ mode, isDark, setMode }), [mode, isDark, setMode]);
  return (
    <ThemeContext.Provider value={value}>
      <FluentProvider theme={isDark ? webDarkTheme : webLightTheme}>
        <MotionBehaviourProvider value={reduceMotion ? 'skip' : 'default'}>
          <div style={{ minHeight: '100%' }}>{children}</div>
        </MotionBehaviourProvider>
      </FluentProvider>
    </ThemeContext.Provider>
  );
}

export function useThemeMode(): ThemeContextValue {
  return useContext(ThemeContext);
}

export function useFluentTheme(): Theme {
  const { isDark } = useThemeMode();
  return isDark ? webDarkTheme : webLightTheme;
}
