import { useEffect } from 'react';
import { isConnectedMessage } from './lib/api';
import { startEvents } from './lib/events';
import { useDetailsShown, useStore } from './store';
import { NARROW, PHONE, useMedia } from './lib/media';
import { ChatView } from './components/ChatView';
import { ComputerViewer } from './components/ComputerViewer';
import { DetailsPanel } from './components/DetailsPanel';
import { Sidebar } from './components/Sidebar';
import { SignIn } from './components/SignIn';
import { ConnectAppsModal } from './components/modals/ConnectAppsModal';
import { CreateBotModal } from './components/modals/CreateBotModal';
import { CreateGroupModal } from './components/modals/CreateGroupModal';
import { SearchModal } from './components/modals/SearchModal';
import { DesktopApproveModal } from './components/modals/DesktopApproveModal';
import { rememberDesktopLogin } from './lib/desktop';
import { rememberSharedBot } from './lib/shareLink';
import { AddSharedBotModal } from './components/modals/AddSharedBotModal';
import { ConfigLayer } from './components/config/ConfigLayer';
import { TasksView } from './components/config/TasksView';
import { useConfigUI } from './configStore';

function Shell() {
  const detailsOpen = useDetailsShown();
  const phone = useMedia(PHONE);
  const narrow = useMedia(NARROW);
  const navOpen = useStore((s) => s.navOpen);
  const modal = useStore((s) => s.modal);
  const viewerOpen = useStore((s) => s.viewerOpen);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const hasBot = useStore((s) => !!s.selectedBotId);
  const view = useConfigUI((s) => s.view);

  useEffect(() => {
    const st = useStore.getState();
    st.loadBots().catch(console.error);
    st.loadComputer().catch(console.error);
    const stop = startEvents();
    // OAuth popups post back here; refresh connection-dependent views and the open transcript.
    const onMsg = (e: MessageEvent) => {
      if (!isConnectedMessage(e)) return;
      const s = useStore.getState();
      s.set({ connectionsVersion: s.connectionsVersion + 1 });
      if (s.selectedBotId) s.loadRows(s.selectedBotId).catch(() => {});
    };
    window.addEventListener('message', onMsg);
    return () => { stop(); window.removeEventListener('message', onMsg); };
  }, []);

  // Global shortcuts: ⌘K search, ⌘B sidebar, ⇧⌘, details, ⌘N new bot.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const st = useStore.getState();
      const key = e.key.toLowerCase();
      if (key === 'k') { e.preventDefault(); st.setModal(st.modal === 'search' ? null : 'search'); }
      else if (key === 'b') { e.preventDefault(); if (matchMedia(PHONE).matches) st.set({ navOpen: !st.navOpen }); else st.set({ sidebarCollapsed: !st.sidebarCollapsed }); }
      else if (e.shiftKey && (key === ',' || key === '<')) { e.preventDefault(); st.showDetails(!(matchMedia(NARROW).matches ? st.detailsOverlay : st.detailsOpen)); }
      else if (key === ',') { e.preventDefault(); useConfigUI.getState().openAppSettings(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  return (
    <div className={`app${collapsed && !phone ? ' is-sidebar-collapsed' : ''}${detailsOpen && hasBot && view === 'chat' ? ' has-details' : ''}${phone ? ' is-phone' : narrow ? ' is-narrow' : ''}${phone && navOpen ? ' is-nav-open' : ''}`}>
      <Sidebar />
      {phone && navOpen && <div className="app__scrim" onClick={() => useStore.getState().set({ navOpen: false })} aria-hidden />}
      {narrow && detailsOpen && hasBot && view === 'chat' && <div className="app__scrim app__scrim--details" onClick={() => useStore.getState().showDetails(false)} aria-hidden />}
      {view === 'tasks' ? <TasksView /> : <ChatView />}
      {detailsOpen && hasBot && view === 'chat' && <DetailsPanel />}
      {modal === 'create' && <CreateBotModal />}
      {modal === 'group' && <CreateGroupModal />}
      {modal === 'search' && <SearchModal />}
      {modal === 'apps' && <ConnectAppsModal />}
      {viewerOpen && <ComputerViewer />}
      <ConfigLayer />
      <DesktopApproveModal />
      <AddSharedBotModal />
    </div>
  );
}

export function App() {
  const authChecked = useStore((s) => s.authChecked);
  const user = useStore((s) => s.user);
  useEffect(() => { rememberDesktopLogin(); rememberSharedBot(); useStore.getState().checkAuth(); }, []);
  if (!authChecked) return <div className="boot" />;
  return user ? <Shell /> : <SignIn />;
}
