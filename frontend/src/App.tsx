import { AuthProvider } from "./providers/AuthProvider";
import { useAuth } from "./providers/AuthContext";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { lazy, Suspense, useEffect, type ReactNode } from "react";

import { Center, MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { BrandLoader } from "./components/BrandLoader";
import { ChunkErrorBoundary } from "./components/ChunkErrorBoundary";
import { ObservabilityReporter } from "./components/ObservabilityReporter";
import { AndroidAppUpdateE2EBridge } from "./features/android-update/AndroidAppUpdateE2EBridge";
import { AndroidAppUpdateProvider } from "./features/android-update/AndroidAppUpdateProvider";
import { getAndroidHostBridge } from "./features/android-update/androidUpdateBridge";
import AuthedLayout from "./layouts/AuthedLayout";
import { MusicProvider } from "./providers/MusicProvider";
import { PwaInstallProvider } from "./providers/PwaInstallProvider";
import { appTheme } from "./theme";
import {
  loadAboutPage,
  loadHomePage,
  loadLoginPage,
  loadScorePage,
  loadSettingsPage,
  loadSyncPage,
  prewarmOfflineUsableChunks,
} from "./utils/prefetchChunks";

const LoginPage = lazy(loadLoginPage);
const HomePage = lazy(loadHomePage);
const SyncPage = lazy(loadSyncPage);
const ScorePage = lazy(loadScorePage);
const SettingsPage = lazy(loadSettingsPage);
const AboutPage = lazy(loadAboutPage);

function PageLoadingFallback() {
  return (
    <Center
      mih={{
        base: "calc(100dvh - 9rem)",
        sm: "calc(100dvh - 13rem)",
      }}
    >
      <BrandLoader />
    </Center>
  );
}

function OfflineChunkPrewarmer() {
  const { offline } = useAuth();
  useEffect(() => prewarmOfflineUsableChunks(offline), [offline]);
  return null;
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { token, offline } = useAuth();
  if (!token && !offline) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

function LoginRoute() {
  const { token } = useAuth();
  return token ? <Navigate to="/app" replace /> : <LoginPage />;
}

/** Redirect to /app if logged in, otherwise to /login */
function DefaultRedirect() {
  const { token, offline } = useAuth();
  return <Navigate to={token || offline ? "/app" : "/login"} replace />;
}

function AppRoutes() {
  const location = useLocation();
  return (
    <ChunkErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<PageLoadingFallback />}>
        <Routes>
          <Route path="/login" element={<LoginRoute />} />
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
            <Route path="/app" element={<HomePage />} />
            <Route path="/app/sync" element={<SyncPage />} />
            <Route path="/app/scores" element={<ScorePage />} />
            <Route path="/app/settings" element={<SettingsPage />} />
          </Route>
          <Route path="/about" element={<AboutPage />} />
          <Route path="*" element={<DefaultRedirect />} />
        </Routes>
      </Suspense>
    </ChunkErrorBoundary>
  );
}

function App() {
  return (
    <MantineProvider
      defaultColorScheme={getAndroidHostBridge() ? "auto" : "light"}
      theme={appTheme}
    >
      <Notifications position="top-center" />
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
    </MantineProvider>
  );
}

export default App;
