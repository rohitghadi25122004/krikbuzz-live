/** Wicket alerts: browser support checks and the subscribe/unsubscribe steps. */
import { api } from './api.ts';

export type PushSupport = 'ok' | 'ios_install' | 'unsupported';
export interface PushEnv { userAgent: string; platform: string; touchPoints: number; standalone: boolean; hasPush: boolean }

/** iPhones and iPads only offer web push to sites opened from the Home Screen. */
export function pushSupport(env: PushEnv): PushSupport {
  if (env.hasPush) return 'ok';
  // iPadOS reports itself as a Mac, but no Mac has a touch screen.
  const ios = /iPhone|iPad|iPod/.test(env.userAgent) || (env.platform === 'MacIntel' && env.touchPoints > 1);
  return ios && !env.standalone ? 'ios_install' : 'unsupported';
}
export function currentPushSupport(): PushSupport {
  return pushSupport({
    userAgent: navigator.userAgent, platform: navigator.platform, touchPoints: navigator.maxTouchPoints,
    standalone: matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true,
    hasPush: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  });
}

export function keyToBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function sameKey(a: ArrayBuffer | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.length) return false;
  const bytes = new Uint8Array(a);
  return b.every((v, i) => v === bytes[i]);
}

/** A browser has one subscription and the server ties it to one match, so remember which. */
const MATCH_KEY = 'kb-push-match';
function rememberMatch(id: string | null): void {
  try { if (id === null) localStorage.removeItem(MATCH_KEY); else localStorage.setItem(MATCH_KEY, id); } catch { /* storage blocked */ }
}
function rememberedMatch(): string | null { try { return localStorage.getItem(MATCH_KEY); } catch { return null; } }

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}
export async function alertsOn(matchId: string): Promise<boolean> {
  return Notification.permission === 'granted' && rememberedMatch() === matchId && (await currentSubscription()) !== null;
}

/** Call from a click only: it may show the browser's permission question. */
export async function turnAlertsOn(matchId: string): Promise<'on' | 'denied' | 'dismissed'> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'dismissed';
  await navigator.serviceWorker.register('/sw.js');
  // `ready` waits for ever if the worker never installs, which would leave the switch stuck.
  const ready = Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('Service worker did not start')), 10_000); }),
  ]);
  const [reg, { publicKey }] = await Promise.all([ready, api<{ publicKey: string }>('/api/push/key')]);
  const key = keyToBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    // The server's key changed; the browser refuses a second key until the old subscription goes.
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api(`/api/matches/${encodeURIComponent(matchId)}/push`, { method: 'POST', body: { subscription: sub.toJSON() } });
  rememberMatch(matchId);
  return 'on';
}

export async function turnAlertsOff(matchId: string): Promise<void> {
  const sub = await currentSubscription();
  rememberMatch(null);
  if (!sub) return;
  await sub.unsubscribe();
  // The address is dead now, so alerts have stopped even if the server cannot be told.
  try { await api(`/api/matches/${encodeURIComponent(matchId)}/push`, { method: 'DELETE', body: { endpoint: sub.endpoint } }); } catch { /* see above */ }
}
