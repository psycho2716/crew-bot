import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export interface MenuItem { label: string; onSelect: () => void; danger?: boolean; hint?: string; icon?: IconName; sub?: string; separatorBefore?: boolean; disabled?: boolean }

/** Small popover menu anchored by its parent (position: relative). Closes on outside click / Escape. */
export function Menu({ items, onClose, align = 'left', placement = 'below', children }: { items: MenuItem[]; onClose: () => void; align?: 'left' | 'right' | 'center'; placement?: 'below' | 'above'; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    const t = setTimeout(() => document.addEventListener('mousedown', down));
    document.addEventListener('keydown', key, true);
    return () => { clearTimeout(t); document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true); };
  }, [onClose]);
  return (
    <div ref={ref} className={`menu is-${align} is-${placement}`} role="menu">
      {children}
      {items.map((it) => (
        <Fragment key={it.label}>
          {it.separatorBefore && <div className="menu__sep" role="separator" />}
          <button type="button" role="menuitem" disabled={it.disabled} className={`menu__item${it.danger ? ' is-danger' : ''}${it.icon ? ' has-icon' : ''}${it.sub ? ' has-sub' : ''}`} onClick={() => { onClose(); it.onSelect(); }}>
            {it.icon && <Icon name={it.icon} size={15} opacity={0.72} className="menu__icon" />}
            <span className="menu__text">
              <span>{it.label}</span>
              {it.sub && <span className="menu__sub">{it.sub}</span>}
            </span>
            {it.hint && <span className="menu__hint">{it.hint}</span>}
          </button>
        </Fragment>
      ))}
    </div>
  );
}
