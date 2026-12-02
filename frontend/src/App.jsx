import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth, isGateDeskUser } from './context/AuthContext';
import { SocketProvider } from './context/SocketContext';
import Sidebar, { MobileNav } from './components/Sidebar';
import { VIEW_TO_PATH, PATH_TO_ROUTE, resolveRoute } from './routes';
import ErrorBoundary from './components/ErrorBoundary';

import LoginView from './views/LoginView';
import StudentDashboardView from './views/StudentDashboardView';
import WorkstationMapView from './views/WorkstationMapView';
import StudentMyBookingsView from './views/StudentMyBookingsView';
import StudentFairnessView from './views/StudentFairnessView';
import StudentNotificationsView from './views/StudentNotificationsView';

import AdminOverviewView from './views/AdminOverviewView';
import AdminAllocationView from './views/AdminAllocationView';
import AdminScheduleView from './views/AdminScheduleView';
import AdminWorkstationsView from './views/AdminWorkstationsView';
import AdminFleetView from './views/AdminFleetView';
import AdminStudentsView from './views/AdminStudentsView';
import AdminAnalyticsView from './views/AdminAnalyticsView';
import AdminAccessControlView from './views/AdminAccessControlView';
import AdminSettingsView from './views/AdminSettingsView';
import AdminAuditLogView from './views/AdminAuditLogView';

function MainLayout() {
  const { profile, clearSession, loading } = useAuth();

  const user = profile?.user;
  const isGateUser = isGateDeskUser(user);

  const initialRoute = typeof window !== 'undefined'
    ? resolveRoute(window.location.pathname, sessionStorage.getItem('fairlab_last_workspace') || (isGateUser ? 'gate' : 'student'))
    : { workspace: isGateUser ? 'gate' : 'student', view: isGateUser ? 'admin-access' : 'student-dashboard', path: isGateUser ? '/access' : '/dashboard' };

  const [isSignedIn, setIsSignedIn] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (window.location.search.includes('login=1')) return false;
    if (sessionStorage.getItem('fairlab_signed_out') === '1') return false;
    if (sessionStorage.getItem('fairlab_signed_in') === '1') return true;
    if (window.location.search.includes('workspace=')) return true;
    // In demo environment, allow direct URL access to /overview, /settings, /book, etc.
    return true;
  });

  const [workspace, setWorkspace] = useState(initialRoute.workspace);
  const [currentView, setCurrentView] = useState(initialRoute.view);

  const handleNavigate = (viewId, replace = false) => {
    // Gate operators are restricted strictly to the QR Pass Verifier / Access Control
    if (isGateUser) {
      viewId = 'admin-access';
    }
    const targetPath = isGateUser ? '/access' : (VIEW_TO_PATH[viewId] || '/dashboard');
    const route = PATH_TO_ROUTE[targetPath] || { workspace: isGateUser ? 'gate' : 'student', view: viewId, path: targetPath };

    const targetWs = isGateUser ? 'gate' : route.workspace;
    setWorkspace(targetWs);
    setCurrentView(viewId);
    sessionStorage.setItem('fairlab_last_workspace', targetWs);

    if (typeof window !== 'undefined') {
      if (window.location.pathname !== targetPath) {
        if (replace) {
          window.history.replaceState(null, '', targetPath);
        } else {
          window.history.pushState(null, '', targetPath);
        }
      }
    }
  };

  const handleSwitchWorkspace = (targetWs, targetView) => {
    let nextView = targetView;
    if (!nextView) {
      if (targetWs === 'gate') nextView = 'admin-access';
      else if (targetWs === 'admin') nextView = 'admin-overview';
      else nextView = 'student-dashboard';
    }
    setWorkspace(targetWs);
    handleNavigate(nextView);
  };

  useEffect(() => {
    if (isGateUser && currentView !== 'admin-access') {
      handleNavigate('admin-access', true);
    }
  }, [isGateUser, currentView]);

  const handleSignOut = () => {
    clearSession();
    sessionStorage.setItem('fairlab_signed_out', '1');
    sessionStorage.removeItem('fairlab_signed_in');
    setIsSignedIn(false);
    if (typeof window !== 'undefined') {
      window.history.pushState(null, '', '/?login=1');
    }
  };

  useEffect(() => {
    // Normalize root URL or alias to canonical path
    if (typeof window !== 'undefined') {
      const canonicalPath = VIEW_TO_PATH[currentView] || '/dashboard';
      if (window.location.pathname !== canonicalPath && (window.location.pathname === '/' || !PATH_TO_ROUTE[window.location.pathname])) {
        window.history.replaceState(null, '', canonicalPath);
      }
    }

    const handlePopState = () => {
      const route = resolveRoute(window.location.pathname, sessionStorage.getItem('fairlab_last_workspace') || 'student');
      setWorkspace(route.workspace);
      setCurrentView(route.view);
      sessionStorage.setItem('fairlab_last_workspace', route.workspace);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [currentView]);

  // Until /api/auth/me answers, render nothing rather than a placeholder dashboard.
  if (isSignedIn && loading && !profile) {
    return <div className="min-h-screen bg-paper" aria-busy="true" />;
  }

  // No valid session (no token, expired cookie, or a production server refusing the
  // dev fallback): show the sign-in page instead of a dashboard full of 401s.
  if (!isSignedIn || !profile) {
    return (
      <LoginView
        onSignedIn={(ws, view) => {
          sessionStorage.removeItem('fairlab_signed_out');
          sessionStorage.setItem('fairlab_signed_in', '1');
          setIsSignedIn(true);
          const target = (initialRoute && initialRoute.path !== '/dashboard') ? initialRoute.view : view;
          handleNavigate(target || (ws === 'admin' ? 'admin-overview' : 'student-dashboard'), true);
        }}
      />
    );
  }

  const isGateWorkspace = workspace === 'gate' || (isGateUser && (currentView === 'admin-access' || currentView === 'student-book'));
  return (
    <div className="min-h-screen bg-paper text-ink antialiased font-sans">
      <Sidebar
        workspace={isGateWorkspace ? 'gate' : workspace}
        currentView={currentView}
        setCurrentView={handleNavigate}
        onSwitchWorkspace={handleSwitchWorkspace}
        onSignOut={handleSignOut}
      />

      <MobileNav
        workspace={isGateWorkspace ? 'gate' : workspace}
        currentView={currentView}
        setCurrentView={handleNavigate}
        onSwitchWorkspace={handleSwitchWorkspace}
        onSignOut={handleSignOut}
      />

      {/* Main Content Canvas */}
      <div className="lg:pl-60">
        <main className="min-h-screen w-full max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-7 pb-16">
          <ErrorBoundary fallbackTitle={`Error rendering ${currentView}`}>
            {/* Student Workspace (5 Screens) */}
            {currentView === 'student-dashboard' && (
              <StudentDashboardView onNavigate={(view) => handleNavigate(view)} />
            )}
            {currentView === 'student-book' && (
              <WorkstationMapView onNavigateToPass={() => handleNavigate('student-bookings')} />
            )}
            {currentView === 'student-bookings' && (
              <StudentMyBookingsView
                onNavigateToBook={() => handleNavigate('student-book')}
                onNavigate={handleNavigate}
              />
            )}
            {currentView === 'student-fairness' && <StudentFairnessView />}
            {currentView === 'student-notifications' && <StudentNotificationsView />}

            {/* Admin Workspace (9 Screens) */}
            {currentView === 'admin-overview' && (
              <AdminOverviewView onNavigate={(view) => handleNavigate(view)} />
            )}
            {currentView === 'admin-allocation' && <AdminAllocationView />}
            {currentView === 'admin-schedule' && <AdminScheduleView />}
            {currentView === 'admin-workstations' && <AdminWorkstationsView />}
            {currentView === 'admin-fleet' && <AdminFleetView />}
            {currentView === 'admin-students' && <AdminStudentsView />}
            {currentView === 'admin-analytics' && <AdminAnalyticsView />}
            {currentView === 'admin-access' && <AdminAccessControlView />}
            {currentView === 'admin-settings' && <AdminSettingsView />}
            {currentView === 'admin-audit' && <AdminAuditLogView />}
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary fallbackTitle="FairLab Global Shell Recovery">
      <AuthProvider>
        <SocketProvider>
          <MainLayout />
        </SocketProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}
