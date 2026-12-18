# Plan: paid models next to free ones, without a runaway bill

Status: proposed 2026-12-18, not started. Owner decisions needed are listed at the end.

## Goal

Bots keep using free models for everyday work and switch to a paid model (Grok 4.7, a paid OpenRouter model, …) only when a task needs it: reasoning, analysis, careful formatting, code, long documents, work on the computer. Spending can never exceed limits the owner sets, and the owner can always see what was spent, on which Bot and which model.

## How it works today (the starting point)

- **One AI provider per user.** `ai_providers` has one row per `user_id` (`server/src/providers/store.ts`). A user cannot have free NVIDIA or Groq models and a paid xAI key at the same time.
- **Auto routing** (`server/src/providers/auto.ts`): `classify()` sorts each turn into `fast`, `standard` or `powerful` with word patterns (greeting, HEAVY, MEDIUM, AGENTIC, code, attachments, length). `tierModels()` maps each tier to a model chosen in Settings, or a guess. `escalate()`, `escalateAfterFailure()` and `fallbackModel()` move up a tier or switch model after trouble.
- **"Free models only"** (`model_routing.free_only`) keeps every tier on free models.
- **Usage** (`server/src/usage.ts`): `usage_events` records provider, model and input/output tokens for every chat, background and tool event. There is no money amount and no limit.
- **A turn can run up to 60 tool steps** (`MAX_STEPS` in `server/src/agent/loop.ts`), each sending the whole conversation again. On a paid model, one long turn is the main way a bill grows.

## Shortcut worth taking first

OpenRouter alone can serve both kinds: its `:free` models and paid models, including xAI's Grok, under one key. OpenRouter also lets a key have a **credit limit**, a hard cap enforced on its side. With OpenRouter as the single provider, Phase 1 below is not needed to start: Phases 2–5 work with one provider, and Phase 1 can come later for a direct xAI key.

## Status (2026-12-18)

- **Phase 1 built:** a separate `extra_providers` table (migration 007) next to the main `ai_providers` row, instead of altering `ai_providers`. Models on an extra provider are written `slug::model`; `withModel()` switches provider per model.
- **Phase 2 partly built:** `model_prices` (the owner's prices), prices read from the provider's listing, a small built-in table, and `usage_events.cost_usd` (migration 008).
- **Phase 4 partly built:** `server/src/providers/budget.ts`. Limits per 24 hours, per calendar month and per request; reserve-then-charge around every Bot model call in `agent/loop.ts`; a blocked paid call carries on with a free model. With limits on, background work, voice calls and the vision helper use free models only. Limits are off until the owner turns them on.
- **Not built yet:** per-Bot limits and paid permission, approval above a set amount, 50/80/100% warnings, the Premium tier (Phase 3), and the spend charts (Phase 5).

## Phase 1: more than one AI provider

- Migration `007_ai_providers_multi.sql`: give `ai_providers` its own `id` (primary key) with `user_id` indexed, plus `name`, `role` (`free`, `paid`, `both`) and `enabled`. Move the current row over as the first provider. Keys stay encrypted as today.
- `store.ts`: `getProviders(userId)`, `getProvider(userId, id)`; `resolveProvider` takes a provider id. The model id stored everywhere becomes `providerId:modelId` (old plain ids keep meaning the first provider).
- Settings → AI provider becomes a list: add, test, enable, remove, like the MCP servers page.
- Tier models can come from any enabled provider: for example Fast = Groq free, Standard = NVIDIA free, Powerful = xAI `grok-4.7`.

## Phase 2: prices for every model

- New table `model_prices(user_id, provider_id, model, input_per_m, output_per_m, cached_input_per_m, source, updated_at)`, prices in US dollars per million tokens.
- Filled automatically where the provider's model list carries prices (OpenRouter's `/models` does). Elsewhere, from a small built-in table for well-known models (for example Grok 4.7 at $2.00 in / $6.00 out). The owner can type or correct a price in Settings.
- A model with no known price, which isn't marked free, counts as **paid at an unknown price**: Auto never picks it without a price, and the owner sees a warning.
- `usage_events` gets `cost_usd` (numeric). `recordUsage` works it out from the tokens and the price, or takes the amount the provider reports (OpenRouter can return the cost of each call).

## Phase 3: smarter routing, free first

The owner's rule that Auto's Powerful tier stays on Mistral Large stays in force. Paid models get a **new fourth tier, Premium**, above Powerful, so today's three tiers keep working as they are and paid work is opt-in.

Each tier gets a policy as well as a model:

| Tier | Default policy |
|---|---|
| Fast (greetings, short questions, go-aheads) | Free only, always. |
| Standard (everyday writing, summaries, lookups, simple tool use) | Free model first. Moves to a cheap paid model only after a failed attempt (`escalateAfterFailure`), and only within budget. |
| Powerful (analysis, code, computer work) | Unchanged: Mistral Large, as the owner set. |
| Premium (hard reasoning, careful formatting, long documents, work that failed on Powerful) | Paid model (for example Grok 4.7), within budget. Falls back to Powerful when the budget says no. |
| Background (summaries, memory upkeep, routine check-ins) | Free only, always. |

Changes to `classify()`:
- Send to Premium: two or more strong signals at once, a correction after a Powerful attempt, and formatting work: "format", "reformat", "table", "layout", "polish", "proofread", "make it look", "template", and documents to produce (docx, xlsx, pptx, pdf).
- Keep the word patterns as the first pass (free, instant). For turns that score in the grey zone (Standard with one weak signal), optionally ask a **free** model one short question, "simple or complex?", before choosing. That costs nothing and stops borderline requests from going paid by habit.
- Corrections ("that's wrong, try again") still move one tier up, but a correction never skips the budget check.

Per-Bot setting: **Paid models: allowed / only when I approve / never.** Some Bots (a chit-chat or Telegram Bot) can be kept on free models forever.

## Phase 4: the budget guard (the part that protects the bill)

All checks run on the server before each model call, so a Bot cannot talk its way past them.

**Where the guard lives.** `server/src/providers/adapt.ts` stays untouched (owner rule). The guard is a new module, `server/src/providers/budget.ts`, called by every place that calls a model, before the call and after it. Today those are:
- `agent/loop.ts`: the main turn, including `fallbackModel`, `escalate` and `escalateAfterFailure` switches, and subagents;
- `agent/memory.ts`: summaries and memory upkeep (`backgroundProvider`);
- `agent/vision-helper.ts`: picture reading. Its candidates fall through to the server's default xAI model and Gemini through the voice key, which may already cost money and are not metered today. They go through the guard too;
- `voice.ts`: voice calls (`autoStandard`);
- `importer.ts` and `providers/routes.ts` (model tests and imports).
A test lists these files and fails if a new file calls `streamChat` or `completeText` without the guard.

**Parallel calls.** Bots, routines and Bot-to-Bot chains run at the same time, so a plain "spent + estimate within the limit" check lets several calls slip through together. The guard therefore **reserves** the estimated cost before a call, **settles** the real cost after it, and releases the difference. Limits are checked against spent + reserved. Reasoning tokens are billed as output, so the output estimate covers them.

1. **Limits the owner sets:** a monthly limit and a daily limit for the account, and an optional monthly limit per Bot. Stored in a new `spend_limits` table. Default: paid models off until the owner sets a limit.
2. **Check before each call:** estimate the cost as the input tokens being sent times the input price, plus the output cap times the output price. If today's or this month's spend plus the estimate would go past a limit, don't call the paid model.
3. **What happens at the limit:** the turn carries on with the best free model, and the Bot says once that it switched to a free model because the paid budget is used up. Nothing fails silently, and nothing stops working.
4. **Warnings:** a notice in the app (and on Telegram, if linked) at 50%, 80% and 100% of a limit.
5. **Per-turn cap:** a single turn may spend at most a set amount on paid models (default $0.50). Past it, the rest of the turn moves to a free model, and the user sees why. This stops a 60-step tool loop from running up the bill.
6. **Context control on paid models:** send a shorter history on paid calls (summaries instead of old tool results), and set a sensible output-token cap. Use prompt caching where the provider supports it, because cached input costs far less.
7. **Approval for big jobs:** if a single task is expected to cost more than a set amount (default $1), the Bot asks first with an approval card showing the estimate.
8. **Backstop at the provider:** set the provider's own cap as a second wall the app can't override: a credit limit on the OpenRouter key, and prepaid xAI credits with automatic top-up turned off. The app never changes provider billing settings itself; the owner sets these in the provider's console.

## Phase 5: seeing the spend

- Settings → Usage shows money next to tokens: today, this week, this month, per Bot and per model, and how much the free models saved (tokens that would have cost money on the paid model).
- Each Bot reply in the chat shows the model it used and its cost, for example "Grok 4.7 · $0.004". It's hidden for free models.
- Settings → Budget: the limits, the current spend against each, and a "Paid models off" switch that takes effect at once.

## Tests

- `classify()`: formatting, documents and reasoning requests go to Powerful; greetings, go-aheads and short questions go to Fast; background work never goes paid.
- Budget guard: a call that would go over the daily, monthly, per-Bot or per-turn limit falls back to a free model; a model with no known price is never picked; the switch notice is sent once.
- Cost maths: tokens times price, cached tokens, and the provider-reported cost when present.
- Migrations: the existing single provider moves over and keeps working.
- No real paid calls in tests: providers are stubbed. One live check at the end, with the owner's approval, on a tiny prompt.

## Order of work and size

1. Phase 2 and Phase 4 (prices, cost recording, budget guard): about 2 days. These make paid models safe to switch on.
2. Phase 3 (free-first routing policies, formatting signals, per-Bot setting): about 1 day.
3. Phase 5 (usage and budget pages, cost per reply): about 1 day.
4. Phase 1 (several providers at once): about 2 days. It can be skipped at first by using OpenRouter for both free and paid models.

## Decisions needed from the owner

- Monthly and daily limits to start with (suggestion: $10 a month, $1 a day, $0.50 per turn).
- Which paid model(s) for Premium: Grok 4.7 direct from xAI, or through OpenRouter.
- Whether to start with OpenRouter only (faster) or build several providers first.
- Which Bots, if any, should never use paid models.
