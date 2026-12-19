import { configApi } from './configApi';
import type { ProviderInfo } from './modelGroups';

/** The account's provider, its default model and the models it lists, shared by every model picker. */
export interface ModelCatalog { provider: string | null; defaultModel: string | null; models: string[]; free?: Record<string, string>; /** What each model reads; missing = text only. */ inputs?: Record<string, string[]>; /** The other providers, whose models are listed as "slug::model". */ providers?: ProviderInfo[]; error?: string }

let cache: Promise<ModelCatalog> | null = null;
let latest = 0;
const listeners = new Set<(c: ModelCatalog) => void>();

/**
 * The cached catalog. `reload` fetches it again (the default model may have changed) and updates every
 * subscribed picker; `refresh` also asks the provider for its model list again.
 */
export function loadModelCatalog(reload = false, refresh = false): Promise<ModelCatalog> {
  if (cache && !reload && !refresh) return cache;
  const id = ++latest;
  const p = configApi.currentModels(refresh).catch((e): ModelCatalog => {
    if (cache === p) cache = null;
    return { provider: null, defaultModel: null, models: [], error: (e as Error).message };
  });
  cache = p;
  void p.then((c) => { if (id === latest) listeners.forEach((fn) => fn(c)); });
  return p;
}

/** Call after the AI provider or its default model is saved, so pickers stop showing the old one. */
export const reloadModelCatalog = () => loadModelCatalog(true);

export function subscribeModelCatalog(fn: (c: ModelCatalog) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
