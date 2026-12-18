import { useEffect, useState } from 'react';
import { configApi, type OwnPrice, type SpendLimits, type SpendNow } from '../../lib/configApi';
import { Field, Switch } from './ui';

type Note = { ok: boolean; text: string } | null;

const money = (n: number) => `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
const toText = (n: number | null) => (n === null ? '' : String(n));
const toLimit = (s: string): number | null => (s.trim() === '' ? null : Number(s));

/**
 * Settings → AI provider → Spending limits: caps on what paid models may cost. Free models are never
 * limited. When a paid model would go over a limit, the Bot carries on with a free model instead.
 */
export function SpendLimitsSection() {
  const [limits, setLimits] = useState<SpendLimits | null>(null);
  const [spend, setSpend] = useState<SpendNow | null>(null);
  const [prices, setPrices] = useState<OwnPrice[]>([]);
  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const [perTurn, setPerTurn] = useState('');
  const [enforced, setEnforced] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const [priceModel, setPriceModel] = useState('');
  const [priceIn, setPriceIn] = useState('');
  const [priceOut, setPriceOut] = useState('');

  useEffect(() => {
    configApi.budget().then((r) => {
      setLimits(r.limits); setSpend(r.spend); setPrices(r.prices);
      setEnforced(r.limits.enforced); setDaily(toText(r.limits.dailyUsd)); setMonthly(toText(r.limits.monthlyUsd)); setPerTurn(toText(r.limits.perTurnUsd));
    }).catch((e) => setNote({ ok: false, text: (e as Error).message }));
  }, []);

  const save = async () => {
    const next: SpendLimits = { enforced, dailyUsd: toLimit(daily), monthlyUsd: toLimit(monthly), perTurnUsd: toLimit(perTurn) };
    if ([next.dailyUsd, next.monthlyUsd, next.perTurnUsd].some((v) => v !== null && (!Number.isFinite(v) || v < 0))) {
      setNote({ ok: false, text: 'Limits must be dollar amounts of 0 or more, or empty for no limit.' });
      return;
    }
    setBusy(true); setNote(null);
    try {
      const r = await configApi.setBudget(next);
      setLimits(r.limits); setSpend(r.spend);
      setNote({ ok: true, text: r.limits.enforced ? 'Saved. Paid models now stay within these limits.' : 'Saved. Limits are off, so paid models are not capped.' });
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
    finally { setBusy(false); }
  };

  const savePrice = async (model: string, input: number | null, output?: number | null) => {
    try {
      const r = await configApi.setModelPrice(model, input, output);
      setPrices(r.prices);
      if (input !== null) { setPriceModel(''); setPriceIn(''); setPriceOut(''); }
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
  };
  const addPrice = () => {
    const i = Number(priceIn), o = Number(priceOut);
    if (!priceModel.trim() || priceIn.trim() === '' || priceOut.trim() === '' || !Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) {
      setNote({ ok: false, text: 'Give the model and both prices, in dollars per million tokens.' });
      return;
    }
    void savePrice(priceModel.trim(), i, o);
  };

  if (!limits) return note ? <section className="cfg-section"><div className="cfg-error">{note.text}</div></section> : null;

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Spending limits</div>
      <div className="cfg-field__hint">
        Caps on what paid models may cost. Free models are never limited. When a paid model would go over a limit,
        the Bot carries on with a free model instead.
      </div>
      {spend && (
        <div className="spend-now">
          <span>Last 24 hours <b>{money(spend.last24h)}</b></span>
          <span>This month <b>{money(spend.thisMonth)}</b></span>
          {spend.reserved > 0 && <span>Running now <b>{money(spend.reserved)}</b></span>}
        </div>
      )}
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Limit paid models</div>
            <div className="cfg-row__sub">Off: paid models run without a cap, though their cost is still counted.</div>
          </div>
          <Switch on={enforced} onChange={setEnforced} label="Limit paid models" />
        </div>
      </div>
      <div className="spend-limits">
        <Field label="Per 24 hours ($)" htmlFor="spend-daily" hint="Empty: no daily limit. 0: no paid models.">
          <input id="spend-daily" className="text-input" inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} />
        </Field>
        <Field label="Per month ($)" htmlFor="spend-monthly">
          <input id="spend-monthly" className="text-input" inputMode="decimal" value={monthly} onChange={(e) => setMonthly(e.target.value)} />
        </Field>
        <Field label="Per request ($)" htmlFor="spend-turn" hint="Everything one message to a Bot may cost.">
          <input id="spend-turn" className="text-input" inputMode="decimal" value={perTurn} onChange={(e) => setPerTurn(e.target.value)} />
        </Field>
      </div>
      {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
      <div className="provider-actions">
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save limits'}</button>
      </div>

      <div className="cfg-section__label">Model prices</div>
      <div className="cfg-field__hint">
        Prices come from the provider’s model list when it has them (OpenRouter does). For others, such as an xAI key,
        add the price here in dollars per million tokens. With limits on, a paid model without a price isn’t used.
      </div>
      {prices.length > 0 && (
        <div className="cfg-card">
          {prices.map((p) => (
            <div key={p.model} className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">{p.model}</div>
                <div className="cfg-row__sub">${p.inputPerM} in · ${p.outputPerM} out, per million tokens</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => savePrice(p.model, null)}>Remove</button>
            </div>
          ))}
        </div>
      )}
      <div className="spend-limits">
        <Field label="Model" htmlFor="price-model" hint="As in the model lists, e.g. xai::grok-4.7">
          <input id="price-model" className="text-input" spellCheck={false} value={priceModel} onChange={(e) => setPriceModel(e.target.value)} />
        </Field>
        <Field label="Input $ / M" htmlFor="price-in">
          <input id="price-in" className="text-input" inputMode="decimal" value={priceIn} onChange={(e) => setPriceIn(e.target.value)} />
        </Field>
        <Field label="Output $ / M" htmlFor="price-out">
          <input id="price-out" className="text-input" inputMode="decimal" value={priceOut} onChange={(e) => setPriceOut(e.target.value)} />
        </Field>
      </div>
      <div className="provider-actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={addPrice}>Add price</button>
      </div>
    </section>
  );
}
