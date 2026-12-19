/** Separator between a provider's slug and a model id ("openrouter::z-ai/glm-5"), as the server writes it. */
export const MODEL_REF_SEP = '::';

export interface ProviderInfo { slug: string; name: string; count: number; error?: string }

export interface ModelGroup {
  /** null for the default provider. */
  slug: string | null;
  name: string;
  error?: string;
  /** Full model refs, as saved on a Bot. */
  models: string[];
}

/** The provider slug of a model ref, when it names one of the extra providers. */
export function refSlug(ref: string, slugs: Set<string>): string | null {
  const at = ref.indexOf(MODEL_REF_SEP);
  if (at <= 0) return null;
  const slug = ref.slice(0, at);
  return slugs.has(slug) ? slug : null;
}

/** A model ref without its provider prefix, for showing under that provider's heading. */
export function modelName(ref: string, slugs: Set<string>): string {
  const slug = refSlug(ref, slugs);
  return slug ? ref.slice(slug.length + MODEL_REF_SEP.length) : ref;
}

/**
 * Split a model list into one group per provider: the default provider first, then the others in the
 * order the server lists them. Providers with no matching model are left out, unless they report an error.
 */
export function groupModels(models: string[], defaultName: string | null, providers: ProviderInfo[] = []): ModelGroup[] {
  const slugs = new Set(providers.map((p) => p.slug));
  const main: ModelGroup = { slug: null, name: defaultName ?? 'Default provider', models: [] };
  const extras = new Map<string, ModelGroup>(providers.map((p) => [p.slug, { slug: p.slug, name: p.name, error: p.error, models: [] }]));
  for (const m of models) {
    const slug = refSlug(m, slugs);
    (slug ? extras.get(slug)! : main).models.push(m);
  }
  return [main, ...extras.values()].filter((g) => g.models.length > 0 || g.error);
}
