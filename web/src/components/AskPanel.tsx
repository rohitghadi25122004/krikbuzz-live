import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure } from '../contracts.ts';
import type { PanelProps } from '../contracts.ts';
import { api } from '../lib/api.ts';
import { plural, retryAfterSeconds } from '../lib/predict.ts';
import { canListen, canSpeak, listen, speak, stopSpeaking, unlockSpeech } from '../lib/voice.ts';
import type { Listener } from '../lib/voice.ts';
import '../styles/panels.css';

interface Entry { id: number; question: string; status: 'waiting' | 'answered' | 'failed'; text: string; grounded: boolean }
const HISTORY = 4;
const SUGGESTIONS = ['What is the score?', 'Who is the top scorer?', 'What happened in the last over?', 'Who has taken the most wickets?'];

export function AskPanel({ matchId }: PanelProps) {
  const id = useId();
  const [question, setQuestion] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [listening, setListening] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const [readAloud, setReadAloud] = useState(false);
  const readAloudRef = useRef(false);
  const listener = useRef<Listener | null>(null);
  const nextId = useRef(1);
  const [voice] = useState(() => ({ listen: canListen(), speak: canSpeak() }));

  useEffect(() => () => { listener.current?.cancel(); stopSpeaking(); }, []);

  const [latest, ...earlier] = entries;
  const busy = latest?.status === 'waiting';

  async function ask(raw: string, spoken = false) {
    const q = raw.trim();
    if (!q || busy) return;
    const entryId = nextId.current++;
    const settle = (patch: Partial<Entry>) => setEntries((list) => list.map((e) => (e.id === entryId ? { ...e, ...patch } : e)));
    setEntries((list) => [{ id: entryId, question: q, status: 'waiting' as const, text: '', grounded: true }, ...list].slice(0, HISTORY + 1));
    setQuestion(''); setVoiceNote(null);
    try {
      const r = await api<{ answer: string; grounded: boolean; intent: string }>(`/api/matches/${encodeURIComponent(matchId)}/ask`, { method: 'POST', body: { question: q } });
      settle({ status: 'answered', text: r.answer, grounded: r.grounded });
      if (spoken && readAloudRef.current) speak(r.answer);
    } catch (err) {
      const status = err instanceof ApiFailure ? err.status : 0;
      settle({
        status: 'failed',
        text: status === 429 ? `That is a lot of questions. Try again in ${plural(retryAfterSeconds(err, 60), 'second')}.`
          : status === 400 && err instanceof ApiFailure ? err.message
          : 'We could not get an answer. Check your connection and try again.',
      });
    }
  }

  function toggleListening() {
    if (listening) { listener.current?.stop(); return; }
    stopSpeaking(); setVoiceNote(null); setQuestion(''); setListening(true);
    listener.current = listen({
      onText: setQuestion,
      onDone: (text, error) => {
        listener.current = null;
        setListening(false); setVoiceNote(error);
        if (text) void ask(text, true);
      },
    });
  }
  function toggleReadAloud(on: boolean) {
    setReadAloud(on); readAloudRef.current = on;
    if (on) unlockSpeech(); else stopSpeaking();
  }
  function onSubmit(e: FormEvent) {
    e.preventDefault();
    listener.current?.cancel();
    void ask(question);
  }

  return (
    <section className="ask-panel" aria-labelledby={`${id}-title`}>
      <h2 className="pp-title" id={`${id}-title`}>Ask about this match</h2>
      <form className="ask-form" onSubmit={onSubmit}>
        <label className="pp-hidden" htmlFor={`${id}-q`}>Your question</label>
        <input id={`${id}-q`} type="text" value={question} maxLength={200} autoComplete="off" enterKeyHint="send" readOnly={listening}
          placeholder={listening ? 'Listening…' : 'Who is batting now?'} aria-describedby={`${id}-note`} onChange={(e) => setQuestion(e.target.value)} />
        {voice.listen && (
          <button type="button" className="ask-mic" data-on={listening || undefined} aria-label={listening ? 'Stop listening' : 'Ask by voice'} disabled={busy} onClick={toggleListening}>
            {listening ? <Stop /> : <Mic />}
          </button>
        )}
        <button type="submit" className="pp-button" disabled={!question.trim() || busy || listening}>Ask</button>
      </form>
      <p className="ask-voice" role="status">{listening ? 'Listening. Ask your question, then pause.' : voiceNote}</p>
      <p className="ask-note" id={`${id}-note`}>Answers come only from this match's data.</p>

      <div className="ask-answer" aria-live="polite">
        {latest && (
          <div className="ask-latest" data-kind={latest.status === 'failed' ? 'failed' : latest.status === 'answered' && !latest.grounded ? 'refused' : undefined}>
            <p className="ask-question">{latest.question}</p>
            {latest.status === 'answered' && !latest.grounded && <p className="ask-flag"><NoEntry /> Not something this match can answer</p>}
            <p className="ask-text">{latest.status === 'waiting' ? 'Checking the scorecard…' : latest.text}</p>
          </div>
        )}
      </div>
      {latest?.status === 'failed' && <button type="button" className="pp-button-quiet" onClick={() => void ask(latest.question)}>Ask again</button>}

      <div className="ask-suggestions" role="group" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => <button key={s} type="button" className="ask-suggestion" disabled={busy || listening} onClick={() => void ask(s)}>{s}</button>)}
      </div>

      {voice.listen && voice.speak && (
        <label className="ask-aloud"><input type="checkbox" checked={readAloud} onChange={(e) => toggleReadAloud(e.target.checked)} /> Read answers aloud when I ask by voice</label>
      )}
      {earlier.length > 0 && (
        <>
          <h3 className="pp-subtitle">Earlier questions</h3>
          <dl className="ask-history">
            {earlier.map((e) => <div key={e.id}><dt>{e.question}</dt><dd>{e.status === 'waiting' ? 'Checking the scorecard…' : e.text}</dd></div>)}
          </dl>
        </>
      )}
    </section>
  );
}

function Mic() {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0014 0M12 18v3" /></svg>;
}
function Stop() {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" /></svg>;
}
function NoEntry() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M4.5 8h7" /></svg>;
}
