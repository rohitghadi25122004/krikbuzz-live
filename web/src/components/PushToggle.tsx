import { useEffect, useId, useState } from 'react';
import { ApiFailure } from '../contracts.ts';
import type { PanelProps } from '../contracts.ts';
import { useAuth } from '../lib/auth.tsx';
import { alertsOn, currentPushSupport, turnAlertsOff, turnAlertsOn } from '../lib/push.ts';
import '../styles/panels.css';

export function PushToggle({ matchId }: PanelProps) {
  const { user, promptLogin } = useAuth();
  const id = useId();
  const [support] = useState(currentPushSupport);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (support !== 'ok') return;
    let stale = false;
    setOn(false);
    alertsOn(matchId).then((v) => { if (!stale) setOn(v); }).catch(() => { /* leave it shown as off */ });
    return () => { stale = true; };
  }, [support, matchId]);

  async function toggle() {
    if (busy) return;
    if (!on && !user) { promptLogin(); return; }
    setBusy(true); setNote(null);
    try {
      if (on) { await turnAlertsOff(matchId); setOn(false); }
      else {
        const result = await turnAlertsOn(matchId);
        setOn(result === 'on');
        if (result === 'denied') setNote('Notifications are blocked for this site. Allow them in your browser settings, then try again.');
        if (result === 'dismissed') setNote('Alerts stay off until you allow notifications.');
      }
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 401) { setNote('Please sign in again to turn on alerts.'); promptLogin(); }
      else setNote(on ? 'Alerts could not be turned off. Please try again.' : 'Alerts could not be turned on. Please try again.');
    } finally { setBusy(false); }
  }

  let help = on ? 'You will get a notification when a wicket falls.' : user ? 'Get a notification when a wicket falls, even with this page closed.' : 'Sign in to get a notification when a wicket falls.';
  if (support === 'ios_install') help = 'On iPhone and iPad, alerts work from the Home Screen. Tap Share, choose "Add to Home Screen", then open the app from there.';
  if (support === 'unsupported') help = 'This browser cannot show match alerts. Try a recent version of Chrome, Edge, Firefox or Safari.';

  return (
    <section className="push-row" aria-labelledby={`${id}-label`}>
      <div className="push-words">
        <h2 className="push-label" id={`${id}-label`}>Wicket alerts</h2>
        <p className="push-help" id={`${id}-help`}>{help}</p>
        <p className="push-note" role="status">{note}</p>
      </div>
      {support === 'ok' && (
        <button type="button" role="switch" className="push-switch" aria-checked={on} aria-busy={busy} aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} onClick={() => void toggle()}>
          <span className="push-track" aria-hidden="true"><span className="push-knob" /></span>
          <span className="push-state" aria-hidden="true">{busy ? 'Wait' : on ? 'On' : 'Off'}</span>
        </button>
      )}
    </section>
  );
}
