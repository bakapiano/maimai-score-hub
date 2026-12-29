import { AuthProvider } from "./providers/AuthProvider";
import { useAuth } from "./providers/AuthContext";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useSearchParams,
} from "react-router-dom";
import { lazy, Suspense, useEffect, type ReactNode } from "react";

import { Center, MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { BrandLoader } from "./components/BrandLoader";
import { ChunkErrorBoundary } from "./components/ChunkErrorBoundary";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ObservabilityReporter } from "./components/ObservabilityReporter";
import { AndroidAppUpdateE2EBridge } from "./features/android-update/AndroidAppUpdateE2EBridge";
import { AndroidAppUpdateProvider } from "./features/android-update/AndroidAppUpdateProvider";
import { getAndroidHostBridge } from "./features/android-update/androidUpdateBridge";
import AuthedLayout from "./layouts/AuthedLayout";
import { MusicProvider } from "./providers/MusicProvider";
import { PwaInstallProvider } from "./providers/PwaInstallProvider";
import { appTheme } from "./theme";
import {
  consumePostLoginRedirect,
  sanitizePostLoginRedirect,
  savePostLoginRedirect,
} from "./utils/postLoginRedirect";
import {
  loadAboutPage,
  loadLoginPage,
  loadOAuthAuthorizePage,
  loadQqBindPage,
  loadScorePage,
  loadSettingsPage,
  loadSyncPage,
  prewarmOfflineUsableChunks,
} from "./utils/prefetchChunks";

const LoginPage = lazy(loadLoginPage);
const SyncPage = lazy(loadSyncPage);
const ScorePage = lazy(loadScorePage);
const SettingsPage = lazy(loadSettingsPage);
const AboutPage = lazy(loadAboutPage);
const OAuthAuthorizePage = lazy(loadOAuthAuthorizePage);
const QqBindPage = lazy(loadQqBindPage);

function PageLoadingFallback() {
  return (
    <Center mih="100dvh">
      <BrandLoader />
    </Center>
  );
}

function OfflineChunkPrewarmer() {
  const { offline } = useAuth();
  useEffect(() => prewarmOfflineUsableChunks(offline), [offline]);
  return null;
}

function RequireAuth({
  children,
  allowOffline = true,
}: {
  children: ReactNode;
  allowOffline?: boolean;
}) {
  const { token, offline } = useAuth();
  const location = useLocation();
  if (!token && (!allowOffline || !offline)) {
    const requested = sanitizePostLoginRedirect(
      `${location.pathname}${location.search}`,
    );
    if (requested && requested !== "/app" && requested !== "/app/sync") {
      savePostLoginRedirect(requested);
      return (
        <Navigate
          to={`/login?redirect=${encodeURIComponent(requested)}`}
          replace
        />
      );
    }
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

function LoginRoute() {
  const { token } = useAuth();
  const [searchParams] = useSearchParams();
  if (token) {
    return (
      <Navigate
        to={consumePostLoginRedirect(searchParams, "/app/sync")}
        replace
      />
    );
  }
  return <LoginPage />;
}

/** Redirect /app index directly to the primary workspace */
function AppIndexRedirect() {
  const { offline } = useAuth();
  return <Navigate to={offline ? "/app/scores" : "/app/sync"} replace />;
}

/** Redirect logged-in / offline users from /about into AuthedLayout (/app/about) */
function PublicAboutRoute() {
  const { token, offline } = useAuth();
  return token || offline ? (
    <Navigate to="/app/about" replace />
  ) : (
    <AboutPage standalone />
  );
}

/** Redirect to workspace if logged in/offline, otherwise to /login */
function DefaultRedirect() {
  const { token, offline } = useAuth();
  const target = offline ? "/app/scores" : token ? "/app/sync" : "/login";
  return <Navigate to={target} replace />;
}

function AppRoutes() {
  const location = useLocation();
  return (
    <ChunkErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<PageLoadingFallback />}>
        <Routes>
          <Route path="/login" element={<LoginRoute />} />
          <Route
            path="/oauth/authorize"
            element={
              <RequireAuth allowOffline={false}>
                <OAuthAuthorizePage />
              </RequireAuth>
            }
          />
          <Route
            element={
              <RequireAuth>
                <MusicProvider>
                  <OfflineChunkPrewarmer />
                  <AuthedLayout />
                </MusicProvider>
              </RequireAuth>
            }
          >
            <Route path="/app" element={<AppIndexRedirect />} />
            <Route path="/app/sync" element={<SyncPage />} />
            <Route path="/app/scores" element={<ScorePage />} />
            <Route path="/app/settings" element={<SettingsPage />} />
            <Route path="/app/about" element={<AboutPage />} />
          </Route>
          <Route
            path="/app/qq-bind"
            element={
              <RequireAuth allowOffline={false}>
                <MusicProvider>
                  <AuthedLayout />
                </MusicProvider>
              </RequireAuth>
            }
          >
            <Route index element={<QqBindPage />} />
          </Route>
          <Route path="/about" element={<PublicAboutRoute />} />
          <Route path="*" element={<DefaultRedirect />} />
        </Routes>
      </Suspense>
    </ChunkErrorBoundary>
  );
}

function App() {
  useEffect(() => {
    document.documentElement.classList.remove("msh-booting");
  }, []);

  return (
    <MantineProvider
      defaultColorScheme={getAndroidHostBridge() ? "auto" : "light"}
      theme={appTheme}
    >
      <Notifications position="top-center" />
      <ErrorBoundary>
        <PwaInstallProvider>
          <BrowserRouter>
            <AuthProvider>
              <AndroidAppUpdateProvider>
                <ObservabilityReporter />
                <AndroidAppUpdateE2EBridge />
                <AppRoutes />
              </AndroidAppUpdateProvider>
            </AuthProvider>
          </BrowserRouter>
        </PwaInstallProvider>
      </ErrorBoundary>
    </MantineProvider>
  );
}

export default App;
