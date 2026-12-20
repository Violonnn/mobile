// context/OfficialPortalContext.tsx
// Exposes the scope verified by the official layout to its tabs and screens.

import React, {
  createContext,
  useContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { OfficialAccessScope } from '../lib/officialRegistration';
import type { OfficialIncidentDraft } from '../lib/officialIncidentDraft';
import {
  officialKindFromScope,
  type OfficialKind,
} from '../lib/officialReports';

type OfficialPortalContextValue = {
  scope: OfficialAccessScope | null;
  officialKind: OfficialKind | null;
  loading: boolean;
  error: string | null;
  draft: OfficialIncidentDraft | null;
};

const OfficialPortalContext = createContext<OfficialPortalContextValue>({
  scope: null,
  officialKind: null,
  loading: true,
  error: null,
  draft: null,
});

export function OfficialPortalProvider({ scope, draft, children }: {
  scope: OfficialAccessScope; draft: OfficialIncidentDraft; children: ReactNode;
}) {
  const value = useMemo(
    () => ({
      scope,
      officialKind: officialKindFromScope(scope),
      loading: false,
      error: null,
      draft,
    }),
    [scope, draft],
  );

  return (
    <OfficialPortalContext.Provider value={value}>
      {children}
    </OfficialPortalContext.Provider>
  );
}

export function useOfficialPortal(): OfficialPortalContextValue {
  return useContext(OfficialPortalContext);
}

const subscribeToNothing = () => () => {};

export function useOfficialDraftField<T>(key: string, initial: T | (() => T)) {
  const { draft } = useOfficialPortal();
  const [fallback, setFallback] = useState(initial);
  // Closing a form retires its writers, even when asynchronous work outlives it.
  const [generation] = useState(() => draft?.generationFor(key) ?? 0);
  const read = () => draft?.generationFor(key) === generation && draft.fields.has(key)
    ? draft.fields.get(key) as T
    : fallback;
  const value = useSyncExternalStore(draft?.subscribe ?? subscribeToNothing, read, read);
  useLayoutEffect(() => {
    if (draft && !draft.fields.has(key)) draft.set(key, fallback, generation);
  }, [draft, key, fallback, generation]);
  const setValue = useCallback((next: SetStateAction<T>) => {
    if (!draft) {
      setFallback(next);
      return;
    }
    if (draft.generationFor(key) !== generation) return;
    const current = draft.fields.has(key) ? draft.fields.get(key) as T : fallback;
    draft.set(key, typeof next === 'function' ? (next as (value: T) => T)(current) : next, generation);
  }, [draft, fallback, generation, key]);
  return [value, setValue] as const;
}
