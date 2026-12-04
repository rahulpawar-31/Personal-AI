import { useState, useEffect, useRef, useCallback } from 'react';
import { apiFetch, fetchSession, clearSession } from './api.js';
import { ToastContainer, toast } from './toast.jsx';
import { endServerSession } from './endServerSession.js';
import ChatPanel from './components/ChatPanel.jsx';
import FluencyPanel from './components/FluencyPanel.jsx';
import EmailPanel from './components/EmailPanel.jsx';
import CalendarPanel from './components/CalendarPanel.jsx';
import TaskPanel from './components/TaskPanel.jsx';
import DigestPanel from './components/DigestPanel.jsx';
import LinkedInPanel from './components/LinkedInPanel.jsx';
import GitHubPanel from './components/GitHubPanel.jsx';
import SlackPanel from './components/SlackPanel.jsx';
import Sidebar from './components/Sidebar.jsx';
import MobileTopBar from './components/MobileTopBar.jsx';
import MobileTabBar from './components/MobileTabBar.jsx';
import CommandPalette from './components/CommandPalette.jsx';
import AuthPage from './AuthPage.jsx';
import OnboardingWizard from './OnboardingWizard.jsx';
import { inviteTokenFromHash, setupGoalKey } from './accessFlow.js';
import { FIRST_TASKS } from '../../shared/firstTasks.mjs';
import SettingsPage from './SettingsPage.jsx';
import AdminPage from './AdminPage.jsx';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts.js';
import { flattenVisualOrder } from './navGroups.js';
import { startGoogleConnect, googleConnectInitPath } from './googleConnect.js';
import { checkSession } from './sessionCheck.js';
import SessionRetry from './components/SessionRetry.jsx';
import { parseGoogleReturn } from './googleReturn.js';
import { createHealthLoader } from './healthLoader.js';

const BASE_NAV = [
  { id: 'digest', label: 'Today', dot: '#5F6064' },
  { id: 'comms', label: 'Mail', dot: '#0F7B5C' },
  { id: 'calendar', label: 'Calendar', dot: '#7F77DD' },
  { id: 'tasks', label: 'Tasks', dot: '#D85A30' },
  { id: 'github', label: 'GitHub', dot: '#24292f' },
  { id: 'linkedin', label: 'LinkedIn', dot: '#0A66C2' },
  { id: 'slack', label: 'Slack', dot: '#611f69' },
  { id: 'chat', label: 'Chat', dot: '#378ADD' },
  { id: 'fluency', label: 'AI Fluency', dot: '#7F77DD' },
  { id: 'settings', label: 'Settings', dot: null },
];
const ADMIN_NAV = { id: 'admin', label: 'Admin', dot: 'var(--danger)' };

// Panel a chat action affects → the toast copy pointing the user at it.
const PANEL_LABEL = { tasks: 'Tasks', calendar: 'Calendar', github: 'GitHub', comms: 'Mail', digest: 'Today' };

export default function App() {
  const [navItems, setNavItems] = useState(BASE_NAV);
  const VALID_VIEWS = new Set([...BASE_NAV.map((n) => n.id), 'admin']);
  const [view, setView] = useState(() => {
    const saved = localStorage.getItem('devos_view');
    return saved && VALID_VIEWS.has(saved) ? saved : 'digest';
  });
  // ChatPanel's send() is a long-lived async closure (streaming response,
  // can take seconds) that keeps whatever handleChatAction instance was in
  // scope at send-time. Reading a live ref instead of the closed-over
  // `view` means the "already there" check below is always current,
  // regardless of which stale handleChatAction instance ends up called.
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  const [connected, setConnected] = useState(false);
  const [health, setHealth] = useState({});
  // Connected-services status for whoever is signed in (see healthLoader.js): the
  // newest request wins and reset() empties it, so one account never sees another's.
  const healthLoaderRef = useRef(null);
  if (!healthLoaderRef.current) {
    healthLoaderRef.current = createHealthLoader(
      () => apiFetch('/api/health').then((r) => (r.ok ? r.json() : null)),
      (d) => {
        setHealth(d);
        setConnected(Boolean(d.google));
      }
    );
  }
  const [taskRefreshKey, setTaskRefreshKey] = useState(0);
  const [calendarRefreshKey, setCalendarRefreshKey] = useState(0);
  const [githubRefreshKey, setGithubRefreshKey] = useState(0);
  const [emailRefreshKey, setEmailRefreshKey] = useState(0);
  const [digestRefreshKey, setDigestRefreshKey] = useState(0);

  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  // The server could not confirm the stored session (down, restarting, no network).
  // The token is kept; the user gets a retry screen, not the sign-in form (#423).
  const [sessionUnavailable, setSessionUnavailable] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [chatPrompt, setChatPrompt] = useState('');
  const [pendingInvite, setPendingInvite] = useState(() => Boolean(inviteTokenFromHash(window.location.hash)));
  const [authPageVersion, setAuthPageVersion] = useState(0);

  const isLoggedIn = Boolean(user);

  function applyUser(u) {
    setUser(u);
    if (u?.isAdmin) setNavItems([...BASE_NAV, ADMIN_NAV]);
    else setNavItems(BASE_NAV);
  }

  function handleAuth(newUser, isSignup, goal) {
    setPendingInvite(false);
    applyUser(newUser);
    // The status loaded at start-up (if any) belonged to a previous session, and a
    // password sign-in does not remount the app: load this account's now (#420).
    healthLoaderRef.current.reset();
    fetchHealth();
    if (isSignup || localStorage.getItem('devos_onboarding') === 'true') {
      if (Object.hasOwn(FIRST_TASKS, goal)) localStorage.setItem(setupGoalKey(newUser.id), goal);
      localStorage.setItem('devos_onboarding', 'true');
      setShowOnboarding(true);
    }
  }

  function handleOnboardingComplete({ prompt, view: nextView } = {}) {
    localStorage.removeItem('devos_onboarding');
    setShowOnboarding(false);
    fetchHealth(); // tools connected during onboarding should show at once
    if (prompt) setChatPrompt(prompt);
    navigateTo(nextView || 'digest');
  }

  function handleLogout() {
    // End the session on the server too, or the refresh cookie stays valid for
    // 30 days. The request reads the token before clearSession removes it, and
    // signing out never waits on the network.
    endServerSession(() => apiFetch('/api/auth/logout', { method: 'POST' }), {
      hadToken: true, // clear the HttpOnly cookie even when memory has no token
      warn: () => toast('Signed out here, but your other sessions may still be active. Sign in and sign out again when you are online.', 'error', 9000),
    });
    clearSession();
    healthLoaderRef.current.reset(); // the next account must not inherit these services
    setUser(null);
  }

  async function handleConnectGoogle() {
    const out = await startGoogleConnect(() => apiFetch(googleConnectInitPath(window.location.origin)));
    if (out.url) {
      window.location.href = out.url;
      return;
    }
    if (out.error === 'session') {
      handleLogout();
      return;
    }
    // The sidebar button and the palette entry both end here, so say what went wrong
    // and leave the button as it was so the user can simply try again.
    toast(out.message, 'error', 7000);
  }

  function fetchHealth() {
    return healthLoaderRef.current.load();
  }

  function handleViewChange(newView) {
    if (view === 'settings') fetchHealth();
    localStorage.setItem('devos_view', newView);
    setView(newView);
  }

  // Keyboard/palette navigation bypasses Sidebar's own click handler (which
  // also closes the mobile drawer) — route both through here so the drawer
  // never gets left open over whatever panel was just jumped to.
  function navigateTo(newView) {
    handleViewChange(newView);
    setSidebarOpen(false);
  }

  function handleChatAction(panel) {
    if (panel === 'tasks') setTaskRefreshKey((k) => k + 1);
    if (panel === 'calendar') setCalendarRefreshKey((k) => k + 1);
    if (panel === 'github') setGithubRefreshKey((k) => k + 1);
    if (panel === 'comms') setEmailRefreshKey((k) => k + 1);
    if (panel === 'digest') setDigestRefreshKey((k) => k + 1);

    // Chat and panels drive the same actions but look disconnected —
    // this makes the link visible instead of silently bumping a refresh key.
    const label = PANEL_LABEL[panel];
    if (label && viewRef.current !== panel) {
      toast(`Updated ${label}`, 'success', 5000, { label: 'View →', onClick: () => handleViewChange(panel) });
    }
  }

  const lastRefreshRef = useRef(Date.now());

  const refreshAll = useCallback(() => {
    lastRefreshRef.current = Date.now();
    setTaskRefreshKey((k) => k + 1);
    setCalendarRefreshKey((k) => k + 1);
    setGithubRefreshKey((k) => k + 1);
    setEmailRefreshKey((k) => k + 1);
    setDigestRefreshKey((k) => k + 1);
    healthLoaderRef.current.load();
  }, []);

  // Auto-refresh: on tab focus (if away >5 min) + every 10 min while active
  useEffect(() => {
    if (!isLoggedIn) return;

    const STALE_MS = 5 * 60 * 1000;
    const INTERVAL_MS = 10 * 60 * 1000;

    function onVisibilityChange() {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshRef.current > STALE_MS) {
        refreshAll();
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refreshAll();
    }, INTERVAL_MS);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearInterval(timer);
    };
  }, [isLoggedIn, refreshAll]);

  // Same order Sidebar renders its groups in (navGroups.js is the shared
  // source of truth) — settings/admin are deliberately excluded, there's
  // no room left in 1-9 once the 8 grouped panels take their slots.
  const shortcutItems = flattenVisualOrder(navItems);

  useKeyboardShortcuts({
    enabled: isLoggedIn && !showOnboarding,
    onCommandPalette: () => setPaletteOpen(true),
    onNavigateIndex: (i) => {
      if (shortcutItems[i]) navigateTo(shortcutItems[i].id);
    },
    onEscape: () => {
      if (paletteOpen) setPaletteOpen(false);
      else if (sidebarOpen) setSidebarOpen(false);
    },
  });

  const paletteItems = [
    ...navItems.map((n) => ({
      id: `nav-${n.id}`,
      label: n.label,
      section: 'Go to',
      dot: n.dot,
      onSelect: () => navigateTo(n.id),
    })),
    { id: 'refresh-all', label: 'Refresh all panels', section: 'Actions', onSelect: refreshAll },
    ...(!connected ? [{ id: 'connect-google', label: 'Connect Google', section: 'Actions', onSelect: handleConnectGoogle }] : []),
  ];

  // Only a 401 clears the token. A 502/503, a network failure or no answer in time
  // keeps it and shows a retry screen, so the user is not asked for a password they
  // may not need to type again.
  async function restoreSession({ isRetry = false } = {}) {
    setSessionUnavailable(false);
    const result = await checkSession(fetchSession);
    if (result.status === 'ok') {
      applyUser(result.user);
      if (localStorage.getItem('devos_onboarding') === 'true') setShowOnboarding(true);
      if (isRetry) fetchHealth(); // start-up did not load it while the server was down
    } else if (result.status === 'invalid') {
      clearSession();
    } else {
      setSessionUnavailable(true);
    }
    setAuthChecked(true);
  }

  function handleRetrySession() {
    setAuthChecked(false); // shows "Loading…" while it tries again
    restoreSession({ isRetry: true });
  }

  function handleSignInAgain() {
    handleLogout();
    setSessionUnavailable(false);
  }

  useEffect(() => {
    // Strip legacy Google fragments immediately; current callbacks use only
    // the HttpOnly cookie and a harmless return marker.
    if (window.location.hash.includes('google_token=')) window.history.replaceState({}, '', '/');
    restoreSession({ isRetry: true });

    const googleReturn = parseGoogleReturn(window.location.search);
    if (googleReturn.connected) {
      setConnected(true);
      if (googleReturn.fromSettings) setView('settings'); // back to where they started
      // Take the marker out of the address bar so a refresh does not repeat it. The
      // onboarding wizard still reads ?connected=true, so it keeps its own marker.
      if (googleReturn.fromSettings || localStorage.getItem('devos_onboarding') !== 'true') {
        window.history.replaceState({}, '', '/');
      }
    }
    // Pasting an invitation into this tab can change only the fragment, without
    // reloading React. Recheck the account choice and remount a signed-out form.
    function onHashChange() {
      setPendingInvite(Boolean(inviteTokenFromHash(window.location.hash)));
      setAuthPageVersion((version) => version + 1);
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  if (!authChecked) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: 'var(--muted)', fontSize: 14 }}>Loading…</div>
    );
  }
  // The toast container is needed here too: the sign-out warning appears after the sign-in page is showing.
  if (!user && sessionUnavailable)
    return (
      <>
        <SessionRetry onRetry={handleRetrySession} onSignOut={handleSignInAgain} />
        <ToastContainer />
      </>
    );
  if (!user)
    return (
      <>
        <AuthPage key={authPageVersion} onAuth={handleAuth} />
        <ToastContainer />
      </>
    );
  if (pendingInvite)
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
        <div style={{ maxWidth: 460, padding: 28, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 16 }}>
          <h1 style={{ fontSize: 26, fontWeight: 600, marginBottom: 12 }}>You are already signed in</h1>
          <p style={{ marginBottom: 18 }}>You are using {user.username}. Sign out to create the account for this invitation.</p>
          <button className="primary" onClick={handleLogout}>
            Sign out and use invitation
          </button>
          <button
            onClick={() => {
              window.history.replaceState({}, '', window.location.pathname + window.location.search);
              setPendingInvite(false);
            }}
            style={{ marginTop: 12 }}
          >
            Continue with my current account
          </button>
        </div>
      </div>
    );
  if (showOnboarding) return <OnboardingWizard user={user} onUserChange={applyUser} onComplete={handleOnboardingComplete} />;

  const isTasksView = view === 'tasks';
  const isChatView = view === 'chat';

  return (
    <div className="app-shell" style={{ display: 'flex', background: 'var(--bg)' }}>
      <ToastContainer />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} items={paletteItems} />

      <Sidebar
        view={view}
        setView={handleViewChange}
        navItems={navItems}
        user={user}
        health={health}
        connected={connected}
        onLogout={handleLogout}
        onConnectGoogle={handleConnectGoogle}
        mobileOpen={sidebarOpen}
        onCloseMobile={() => setSidebarOpen(false)}
      />

      <main
        className="app-main"
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg)',
          minWidth: 0,
          minHeight: 0,
        }}
      >
        <MobileTopBar onOpenMenu={() => setSidebarOpen(true)} />
        <div
          className={isTasksView || isChatView ? 'main-content--tight' : 'main-content'}
          style={{
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <div style={{ display: view === 'digest' ? 'block' : 'none' }}>
            <DigestPanel
              health={health}
              connected={connected}
              refreshKey={digestRefreshKey}
              userName={user?.username}
              onNavigate={navigateTo}
              onAsk={(text) => {
                setChatPrompt(text);
                navigateTo('chat');
              }}
              onOpenPalette={() => setPaletteOpen(true)}
              onGoToSettings={() => handleViewChange('settings')}
            />
          </div>
          <div style={{ display: view === 'comms' ? 'block' : 'none' }}>
            <EmailPanel
              userId={user?.id}
              connected={connected}
              refreshKey={emailRefreshKey}
              onConnectGoogle={handleConnectGoogle}
              onGoToSettings={() => handleViewChange('settings')}
            />
          </div>
          <div style={{ display: view === 'calendar' ? 'block' : 'none' }}>
            <CalendarPanel
              connected={connected}
              refreshKey={calendarRefreshKey}
              onConnectGoogle={handleConnectGoogle}
              onGoToSettings={() => handleViewChange('settings')}
            />
          </div>
          <div style={{ display: isTasksView ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
            <TaskPanel refreshKey={taskRefreshKey} onGoToSettings={() => handleViewChange('settings')} />
          </div>
          <div style={{ display: view === 'github' ? 'block' : 'none' }}>
            <GitHubPanel userId={user?.id} health={health} refreshKey={githubRefreshKey} onGoToSettings={() => handleViewChange('settings')} />
          </div>
          <div style={{ display: view === 'linkedin' ? 'block' : 'none' }}>
            <LinkedInPanel health={health} />
          </div>
          <div style={{ display: view === 'slack' ? 'block' : 'none' }}>
            <SlackPanel health={health} onGoToSettings={() => handleViewChange('settings')} />
          </div>
          <div style={{ display: isChatView ? 'flex' : 'none', flex: 1, flexDirection: 'column', minHeight: 0 }}>
            <ChatPanel
              onAction={handleChatAction}
              health={health}
              connected={connected}
              user={user}
              prompt={chatPrompt}
              onPromptUsed={() => setChatPrompt('')}
            />
          </div>
          {view === 'fluency' && <FluencyPanel />}
          {view === 'settings' && (
            <SettingsPage
              user={user}
              onLogout={handleLogout}
              onUserChange={applyUser}
              health={health}
              onQuickSetup={() => {
                localStorage.setItem('devos_onboarding', 'true');
                setShowOnboarding(true);
              }}
            />
          )}
          {view === 'admin' && <AdminPage user={user} />}
        </div>
        <MobileTabBar view={view} setView={navigateTo} onOpenMore={() => setSidebarOpen(true)} />
      </main>
    </div>
  );
}
