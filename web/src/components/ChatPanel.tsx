import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { ChatMessage } from '../../../shared/protocol.ts';
import { ApiFailure } from '../contracts.ts';
import type { PanelProps } from '../contracts.ts';
import { api } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { plural, retryAfterSeconds } from '../lib/predict.ts';
import '../styles/panels.css';

const LIMIT = 300;
const COUNTER_FROM = 240;
const NEAR_BOTTOM_PX = 48;
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function ChatPanel({ matchId, live }: PanelProps) {
  const { user, promptLogin } = useAuth();
  const id = useId();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [waitUntil, setWaitUntil] = useState(0);
  const [waitLeft, setWaitLeft] = useState(0);
  const [unseen, setUnseen] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);

  const messages = live.chat;
  const last = messages.at(-1);
  const lastId = last?.id;
  const lastIsOwn = last !== undefined && last.userId === user?.id;

  function toBottom() {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinned.current = true;
    setUnseen(false);
  }
  useLayoutEffect(() => {
    if (lastId === undefined) return;
    if (pinned.current || lastIsOwn) toBottom();
    else setUnseen(true);
  }, [lastId, lastIsOwn]);
  // The panel may first be laid out while hidden behind a tab, or resized by the phone keyboard.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (pinned.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  function onScroll() {
    const el = logRef.current;
    if (!el || el.clientHeight === 0) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (pinned.current) setUnseen(false);
  }

  useEffect(() => {
    if (waitUntil === 0) return;
    const tick = () => {
      const left = Math.ceil((waitUntil - Date.now()) / 1000);
      setWaitLeft(Math.max(0, left));
      if (left <= 0) { setWaitUntil(0); setNotice(null); }
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [waitUntil]);

  const text = draft.trim();
  // Counted the way the server does, so an emoji is one character.
  const length = [...text].length;
  const over = length - LIMIT;
  const waiting = waitUntil > 0;

  async function send() {
    if (!text || over > 0 || sending || waiting) return;
    if (!user) { promptLogin(); return; }
    setSending(true); setNotice(null);
    try {
      const { message } = await api<{ message: ChatMessage }>(`/api/matches/${encodeURIComponent(matchId)}/chat`, { method: 'POST', body: { text } });
      live.addChat(message);
      // Keep anything typed while the message was on its way.
      setDraft((d) => (d.trim() === text ? '' : d));
      inputRef.current?.focus();
    } catch (err) {
      const status = err instanceof ApiFailure ? err.status : 0;
      if (status === 429) {
        const secs = retryAfterSeconds(err, 10);
        setWaitLeft(secs); setWaitUntil(Date.now() + secs * 1000);
        setNotice('That was a lot of messages at once. Your text is saved, and you can send it in a moment.');
      } else if (status === 422) setNotice('That message was not sent because it may hurt someone. Change the wording and try again.');
      else if (status === 401) { setNotice('Please sign in again to send this.'); promptLogin(); }
      else if (status === 400) setNotice(`Messages need to be between 1 and ${LIMIT} characters.`);
      else setNotice('Your message was not sent. Check your connection and try again.');
    } finally { setSending(false); }
  }
  function onSubmit(e: FormEvent) { e.preventDefault(); void send(); }
  function onKeyDown(e: KeyboardEvent) {
    // Enter while composing Hindi, Tamil etc. picks a suggestion; it must not send.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
  }

  let empty = null;
  if (messages.length === 0) {
    if (live.loading) empty = <p className="ch-empty">Loading chat…</p>;
    else if (live.error) empty = <div className="pp-problem"><p>We could not load the chat.</p><button type="button" className="pp-button-quiet" onClick={live.retry}>Try again</button></div>;
    else empty = <p className="ch-empty">No messages yet. Say something about the last ball.</p>;
  }

  return (
    <section className="ch-panel" aria-labelledby={`${id}-title`}>
      <h2 className="pp-title" id={`${id}-title`}>Match chat</h2>
      <div className="ch-frame">
        <div className="ch-log" ref={logRef} role="log" aria-labelledby={`${id}-title`} tabIndex={0} onScroll={onScroll}>
          {empty}
          {messages.map((m) => {
            const own = m.userId === user?.id;
            return (
              <div key={m.id} className={own ? 'ch-message ch-own' : 'ch-message'}>
                <p className="ch-head"><span className="ch-name">{own ? 'You' : m.name}</span> <time dateTime={m.ts}>{clock.format(new Date(m.ts))}</time></p>
                <p className="ch-text">{m.text}</p>
              </div>
            );
          })}
        </div>
        {unseen && <button type="button" className="ch-new" onClick={() => { toBottom(); logRef.current?.focus(); }}><Down /> New messages</button>}
      </div>
      <p className="ch-notice" role="alert">{notice}</p>
      {user ? (
        <form className="ch-composer" onSubmit={onSubmit}>
          <label className="pp-hidden" htmlFor={`${id}-text`}>Your message</label>
          <textarea id={`${id}-text`} ref={inputRef} rows={1} value={draft} placeholder="Message the crowd" enterKeyHint="send" autoComplete="off"
            aria-invalid={over > 0 || undefined} aria-describedby={length >= COUNTER_FROM ? `${id}-count` : undefined}
            onChange={(e) => { setDraft(e.target.value); if (!waiting) setNotice(null); }} onKeyDown={onKeyDown} />
          <button type="submit" className="pp-button ch-send" disabled={!text || over > 0 || sending || waiting}>
            {waiting ? `Wait ${waitLeft} s` : sending ? 'Sending…' : 'Send'}
          </button>
          {length >= COUNTER_FROM && (
            <p className="ch-count" id={`${id}-count`} data-over={over > 0 || undefined}>
              {over > 0 ? `${plural(over, 'character')} too long` : `${plural(-over, 'character')} left`}
            </p>
          )}
        </form>
      ) : (
        <button type="button" className="pp-button ch-signin" onClick={promptLogin}>Sign in to chat</button>
      )}
    </section>
  );
}

function Down() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M8 2.5v11M3.5 9L8 13.5 12.5 9" /></svg>;
}
