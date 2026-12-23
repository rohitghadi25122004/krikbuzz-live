import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { LiveMatch } from './contracts.ts';
import { AskPanel } from './components/AskPanel.tsx';
import { BallFeed } from './components/BallFeed.tsx';
import { ChatPanel } from './components/ChatPanel.tsx';
import { Header } from './components/Header.tsx';
import { Leaderboard } from './components/Leaderboard.tsx';
import { MatchList } from './components/MatchList.tsx';
import { OverStrip } from './components/OverStrip.tsx';
import { PredictPanel } from './components/PredictPanel.tsx';
import { PushToggle } from './components/PushToggle.tsx';
import { Middle, MiniScore, Scoreboard } from './components/Scoreboard.tsx';
import { Scorecard } from './components/Scorecard.tsx';
import { ErrorState, Icon, Skeleton } from './components/States.tsx';
import { Summaries } from './components/Summaries.tsx';
import { panelId, TabBar, tabId } from './components/TabBar.tsx';
import type { Tab } from './components/TabBar.tsx';
import { announcement, shortName } from './lib/ball.ts';
import { useLiveMatch } from './lib/live.ts';
import { useScrolledPast, useWide } from './lib/view.ts';

type MainTab = 'live' | 'scorecard';
type SideTab = 'predict' | 'chat' | 'ask';
type AnyTab = MainTab | SideTab;

const MAIN: Tab<MainTab>[] = [
  { id: 'live', label: 'Live', icon: <Icon name="live" /> },
  { id: 'scorecard', label: 'Scorecard', icon: <Icon name="scorecard" /> },
];
const SIDE: Tab<SideTab>[] = [
  { id: 'predict', label: 'Predict', icon: <Icon name="predict" /> },
  { id: 'chat', label: 'Chat', icon: <Icon name="chat" /> },
  { id: 'ask', label: 'Ask', icon: <Icon name="ask" /> },
];
const isMain = (id: AnyTab): id is MainTab => id === 'live' || id === 'scorecard';
const matchFromUrl = (): string => new URLSearchParams(location.search).get('match') || 'demo';

export function App() {
  const [matchId, setMatchId] = useState(matchFromUrl);
  const [listOpen, setListOpen] = useState(false);
  useEffect(() => {
    const onBack = (): void => setMatchId(matchFromUrl());
    window.addEventListener('popstate', onBack);
    return () => window.removeEventListener('popstate', onBack);
  }, []);
  function choose(id: string) {
    if (id === matchId) return;
    history.pushState(null, '', `/?match=${encodeURIComponent(id)}`);
    setMatchId(id);
  }
  return (
    <>
      <a className="skip" href="#content">Skip to the match</a>
      <Header onMatches={() => setListOpen(true)} />
      {/* A different match is a different page: start its tabs, drafts and scroll afresh. */}
      <MatchCentre key={matchId} matchId={matchId} />
      {listOpen && <MatchList current={matchId} onSelect={choose} onClose={() => setListOpen(false)} />}
    </>
  );
}

function MatchCentre({ matchId }: { matchId: string }) {
  const live = useLiveMatch(matchId);
  const { state, match, connection } = live;
  const wide = useWide();
  const [main, setMain] = useState<MainTab>('live');
  const [side, setSide] = useState<SideTab>('predict');
  /** On a phone one tab shows at a time; this is it. */
  const [active, setActive] = useState<AnyTab>('live');
  const [visited, setVisited] = useState<ReadonlySet<AnyTab>>(new Set(['live', 'predict']));

  const scrolls = useRef(new Map<AnyTab, number>());
  const restore = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (restore.current === null) return;
    window.scrollTo({ top: restore.current, behavior: 'instant' });
    restore.current = null;
  }, [active]);

  function select(id: AnyTab) {
    if (!wide && id !== active) {
      scrolls.current.set(active, window.scrollY);
      restore.current = scrolls.current.get(id) ?? 0;
    }
    setVisited((v) => (v.has(id) ? v : new Set(v).add(id)));
    if (isMain(id)) setMain(id); else setSide(id);
    setActive(id);
  }

  const board = useRef<HTMLDivElement>(null);
  const boardVisible = wide || active === 'live';
  const boardGone = useScrolledPast(board, state !== null);

  useEffect(() => {
    const now = state?.innings.at(-1);
    document.title = state && now ? `${shortName(state, now.battingTeam)} ${now.score.runs}/${now.score.wickets} (${now.score.overs}) | Krikbuzz Live` : 'Krikbuzz Live';
  }, [state]);

  const panel = (id: AnyTab, content: () => ReactNode) => {
    const open = wide ? id === main || id === side : id === active;
    return (
      <div key={id} role="tabpanel" id={panelId('view', id)} aria-labelledby={tabId('view', id)} tabIndex={0} hidden={!open} className="panel">
        {/* Once opened, a tab stays mounted: a half-typed message must survive a look at the score. */}
        {visited.has(id) && content()}
      </div>
    );
  };
  const props = { matchId, live };

  return (
    <>
      {!wide && <div className="bottom"><TabBar<AnyTab> name="view" label="Match sections" className="bottom-tabs" tabs={[...MAIN, ...SIDE]} active={active} onSelect={select} /></div>}
      {state && <MiniScore state={state} connection={connection} pinned={!boardVisible} shown={!boardVisible || boardGone} />}
      <main id="content" tabIndex={-1} className="layout">
        <div className="column">
          <div ref={board} hidden={!boardVisible}>
            {state ? <Scoreboard state={state} match={match} connection={connection} />
              : live.loading ? <div className="board board-loading"><Skeleton rows={3} label="Loading the score" /></div>
              : <ErrorState title="The match did not load" message={live.error ?? 'Try again.'} onRetry={live.retry} />}
          </div>
          {wide && <TabBar<MainTab> name="view" label="Score views" className="tabs" tabs={MAIN} active={main} onSelect={select} />}
          {panel('live', () => (state ? (
            <>
              <Middle state={state} />
              <OverStrip balls={state.currentOver} />
              <PushToggle {...props} />
              <BallFeed live={live} />
            </>
          ) : live.loading && <Skeleton rows={6} label="Loading ball by ball" />))}
          {panel('scorecard', () => (state ? (
            <>
              <Scorecard state={state} />
              <Summaries summaries={live.summaries} game={state.game} />
            </>
          ) : live.loading ? <Skeleton rows={8} label="Loading the scorecard" />
            : <ErrorState title="The scorecard did not load" message={live.error ?? 'Try again.'} onRetry={live.retry} />))}
        </div>
        <div className="column column-side">
          {wide && <TabBar<SideTab> name="view" label="Join in" className="tabs" tabs={SIDE} active={side} onSelect={select} />}
          {panel('predict', () => <><PredictPanel {...props} /><Leaderboard {...props} /></>)}
          {panel('chat', () => <><Watching online={live.online} /><ChatPanel {...props} /></>)}
          {panel('ask', () => <AskPanel {...props} />)}
        </div>
      </main>
      <Announcer live={live} />
    </>
  );
}

function Watching({ online }: { online: number }) {
  return <p className="watching">{online > 0 ? `${online} watching now` : ''}</p>;
}

/** The only live region for the score: wickets, boundaries and ends of overs, not every ball. */
function Announcer({ live: { state, balls, connection } }: { live: LiveMatch }) {
  const [text, setText] = useState('');
  const heard = useRef<number | null>(null);
  const seq = state?.lastSeq ?? null;
  useEffect(() => {
    if (seq === null || connection !== 'live') return;
    const before = heard.current;
    heard.current = seq;
    if (before === null || seq <= before) return;
    // After a break, only the latest news matters.
    const news = balls.filter((b) => b.seq > before).slice(-6).flatMap((b) => announcement(b) ?? []).at(-1);
    if (news) setText(news);
  }, [seq, connection, balls]);
  return <p className="hidden" role="status" aria-live="polite">{text}</p>;
}
