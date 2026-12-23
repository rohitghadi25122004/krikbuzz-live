import { useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

export interface Tab<T extends string> { id: T; label: ReactNode; icon?: ReactNode }
interface Props<T extends string> { name: string; label: string; tabs: Tab<T>[]; active: T; onSelect: (id: T) => void; className: string }

export const tabId = (name: string, id: string): string => `${name}-tab-${id}`;
export const panelId = (name: string, id: string): string => `${name}-panel-${id}`;

/** Tabs with one Tab stop; arrow keys, Home and End move between them. */
export function TabBar<T extends string>({ name, label, tabs, active, onSelect, className }: Props<T>) {
  const list = useRef<HTMLDivElement>(null);
  function onKeyDown(e: KeyboardEvent) {
    const at = tabs.findIndex((t) => t.id === active);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const index = (to + tabs.length) % tabs.length;
    onSelect(tabs[index]!.id);
    list.current?.querySelectorAll<HTMLElement>('[role=tab]')[index]?.focus();
  }
  return (
    <div ref={list} role="tablist" aria-label={label} className={className} onKeyDown={onKeyDown}>
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" id={tabId(name, t.id)} aria-controls={panelId(name, t.id)}
          aria-selected={t.id === active} tabIndex={t.id === active ? 0 : -1} onClick={() => onSelect(t.id)}>
          {t.icon}<span>{t.label}</span>
        </button>
      ))}
    </div>
  );
}
