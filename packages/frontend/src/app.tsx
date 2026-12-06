/*
 * Authentication gate, route table and the authenticated application shell. Boot
 * restores the session through the refresh cookie, then the socket connects and syncs
 * before any page shows live data.
 */
import { useCallback, useEffect, useState } from 'react';
import { Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { currentAccessToken } from './api.ts';
import { sessionStore, useStore, conversationsStore, friendsStore, totalUnread } from './stores.ts';
import { bootSession, signOut, startTokenRefresh } from './session.ts';
import { SocketProvider } from './socket-context.tsx';
import { AppShell, ConfirmDialog, type Section } from './ui.tsx';
import { PageTransition, RouteProgress } from './motion.tsx';
import { matchRoute, navigate, usePath } from './router.tsx';
import { LoginPage, RegisterPage } from './pages/auth.tsx';
import { OnboardingPage, hasFinishedOnboarding } from './pages/onboarding.tsx';
import { MessagesPage } from './pages/messages.tsx';
import { FriendsPage } from './pages/friends.tsx';
import { SettingsPage } from './pages/settings.tsx';

const useStyles = makeStyles({
  boot: {
    minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px',
    backgroundColor: tokens.colorNeutralBackground3,
  },
});

function BootScreen({ label }: { label: string }) {
  const styles = useStyles();
  return (
    <div className={styles.boot}>
      <Spinner size="medium" />
      <Text size={300} style={{ color: tokens.colorNeutralForeground3 }}>{label}</Text>
    </div>
  );
}

/** Parses the query part so the sign-in page can prefill a registered username. */
function queryValue(search: string, key: string): string {
  const query = search.indexOf('?');
  return query < 0 ? '' : new URLSearchParams(search.slice(query + 1)).get(key) ?? '';
}

export function App() {
  const path = usePath();
  const session = useStore(sessionStore);
  const conversations = useStore(conversationsStore);
  const friends = useStore(friendsStore);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signOutBusy, setSignOutBusy] = useState(false);

  useEffect(() => { void bootSession(); }, []);

  useEffect(() => {
    if (session.phase !== 'authenticated') return;
    return startTokenRefresh(() => {
      sessionStore.set({ identity: null, device: null, profile: null, phase: 'unauthenticated', problem: '登录状态已过期，请重新登录' });
    });
  }, [session.phase]);

  const requiresAuth = !path.startsWith('/login') && !path.startsWith('/register');
  useEffect(() => {
    if (session.phase === 'booting') return;
    if (session.phase === 'unauthenticated' && requiresAuth) navigate('/login', { replace: true });
    if (session.phase === 'authenticated' && !requiresAuth) navigate('/messages', { replace: true });
  }, [requiresAuth, session.phase]);

  useEffect(() => {
    if (session.phase !== 'authenticated' || !session.identity) return;
    if (hasFinishedOnboarding(session.identity.account_id)) return;
    if (path.startsWith('/welcome')) return;
    navigate('/welcome', { replace: true });
  }, [path, session.identity, session.phase]);

  const leave = useCallback(async () => {
    setSignOutBusy(true);
    await signOut();
    setSignOutBusy(false);
    setSignOutOpen(false);
    navigate('/login', { replace: true });
  }, []);

  const authPath = path.startsWith('/register') ? 'register' : 'login';
  const outerPath = session.phase === 'booting' ? 'boot'
    : session.phase !== 'authenticated' || !session.identity || !session.profile ? authPath
      : path.startsWith('/welcome') ? 'welcome' : 'workspace';

  function renderPage() {
    if (session.phase === 'booting') return <BootScreen label="正在恢复会话" />;

    if (session.phase !== 'authenticated' || !session.identity || !session.profile) {
      const route = path.startsWith('/register') ? 'register' : 'login';
      const content = route === 'register'
        ? <RegisterPage />
        : <LoginPage prefill={queryValue(path, 'username')} registered={queryValue(path, 'registered') === '1'} />;
      return (
        <>
          {content}
          {session.problem ? (
            <Text role="alert" size={200} style={{ position: 'fixed', bottom: '16px', left: 0, right: 0, textAlign: 'center', color: tokens.colorPaletteRedForeground1 }}>
              {session.problem}
            </Text>
          ) : null}
        </>
      );
    }

    if (path.startsWith('/welcome')) {
      return <OnboardingPage />;
    }

    const section: Section = path.startsWith('/friends') ? 'friends' : path.startsWith('/settings') ? 'settings' : 'messages';
    const conversationMatch = matchRoute('/messages/:id', path);
    const page = section === 'friends' ? <FriendsPage />
      : section === 'settings' ? <SettingsPage />
        : conversationMatch ? <MessagesPage conversationId={conversationMatch.id!} /> : <MessagesPage />;

    return (
      <SocketProvider token={currentAccessToken} deviceId={session.identity.device_id} device={session.device!}>
        <AppShell
          section={section}
          unread={totalUnread(conversations.conversations)}
          pendingRequests={friends.requests.length}
          account={{ username: session.profile.username, nickname: session.profile.nickname, avatar: session.profile.avatar }}
          onSignOut={() => setSignOutOpen(true)}
        >
          <PageTransition path={path}>{page}</PageTransition>
        </AppShell>
        <ConfirmDialog
          open={signOutOpen}
          options={{ title: '退出登录', message: '退出后需要重新登录才能收发消息。', confirmLabel: '退出', busy: signOutBusy }}
          onCancel={() => setSignOutOpen(false)}
          onConfirm={() => void leave()}
        />
      </SocketProvider>
    );
  }

  return <><RouteProgress path={path.split('?')[0] ?? path} /><PageTransition path={outerPath}>{renderPage()}</PageTransition></>;
}
