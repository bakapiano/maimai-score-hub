import {
  Alert,
  Anchor,
  AppShell,
  Box,
  Group,
  Indicator,
  Menu,
  NavLink,
  Stack,
  Text,
  ThemeIcon,
  UnstyledButton,
  useComputedColorScheme,
} from "@mantine/core";
import {
  IconBug,
  IconInfoCircle,
  IconMusic,
  IconRefresh,
  IconSettings,
} from "@tabler/icons-react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useCallback, useEffect, useMemo } from "react";

import { HeaderProfileCard, type MiniProfile } from "../components/MiniProfileCard";
import { AppHeader } from "../components/AppHeader";
import { IcpFooter } from "../components/IcpFooter";
import { PageHeader } from "../components/PageHeader";
import { useAuth } from "../providers/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { getCachedProfile } from "../utils/offlineCache";
import { SETTINGS_SECURITY_IDLE_TTL_MS } from "../utils/settingsSecurityCache";
import { prefetchSettingsSecurityData } from "../utils/settingsSecurityPrefetch";
import { useAndroidAppUpdate } from "../features/android-update/AndroidAppUpdateContext";

type PageMeta = {
  label: string;
  to: string;
  title: string;
  description: string;
  icon: React.ReactNode;
  color?: string;
  hidden?: boolean;
};

const pages: PageMeta[] = [
  {
    label: "同步数据",
    to: "/app/sync",
    title: "同步数据",
    description: "从 maimai DX NET 同步游戏成绩",
    icon: <IconRefresh size={18} />,
    color: "blue",
  },
  {
    label: "乐曲成绩",
    to: "/app/scores",
    title: "乐曲成绩",
    description: "查看 B50、定数表、牌子进度与成绩历史",
    icon: <IconMusic size={18} />,
    color: "grape",
  },
  {
    label: "网站设置",
    to: "/app/settings",
    title: "网站设置",
    description: "名片外链、外观、账号与缓存",
    icon: <IconSettings size={18} />,
    color: "gray",
  },
  {
    label: "关于网站",
    to: "/app/about",
    title: "关于网站",
    description: "项目说明、交流群与帮助",
    icon: <IconInfoCircle size={18} />,
    color: "teal",
  },
  {
    label: "Debug",
    to: "/app/debug",
    title: "调试工具",
    description: "用于开发和调试的内部工具页面",
    icon: <IconBug size={18} />,
    color: "orange",
    hidden: true,
  },
];

function readLastFriendCode() {
  try {
    return localStorage.getItem("lastFriendCode");
  } catch {
    return null;
  }
}

function readCachedMiniProfile(friendCode?: string | null): MiniProfile | null {
  const cached = getCachedProfile();
  if (!cached) {
    return null;
  }

  const knownFriendCode = friendCode ?? readLastFriendCode();
  if (
    cached.friendCode &&
    knownFriendCode &&
    cached.friendCode !== knownFriendCode
  ) {
    return null;
  }

  return { avatarUrl: cached.avatarUrl, username: cached.username };
}

function MobileBottomNav({
  pathname,
  colorScheme,
  updateAvailable,
  onNavigate,
  onPrefetchSettings,
}: {
  pathname: string;
  colorScheme: "light" | "dark";
  updateAvailable: boolean;
  onNavigate: (to: string) => void;
  onPrefetchSettings: () => void;
}) {
  const items = [
    {
      label: "更新",
      icon: <IconRefresh size={22} />,
      color: "blue",
      active: pathname === "/app/sync",
      onClick: () => onNavigate("/app/sync"),
      onPrefetch: undefined,
    },
    {
      label: "成绩",
      icon: <IconMusic size={22} />,
      color: "grape",
      active: pathname === "/app/scores",
      onClick: () => onNavigate("/app/scores"),
      onPrefetch: undefined,
    },
    {
      label: "设置",
      icon: <IconSettings size={22} />,
      color: "gray",
      active: pathname === "/app/settings",
      showUpdateDot: updateAvailable,
      onClick: () => onNavigate("/app/settings"),
      onPrefetch: onPrefetchSettings,
    },
  ];

  const backgroundColor =
    colorScheme === "dark"
      ? "var(--mantine-color-dark-7)"
      : "var(--mantine-color-white)";

  return (
    <Box
      hiddenFrom="sm"
      style={{
        position: "fixed",
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: "var(--mantine-z-index-app)",
        boxSizing: "border-box",
        height: "var(--msh-mobile-bottom-nav-height)",
        paddingTop: 0,
        paddingRight:
          "calc(12px + var(--msh-mobile-safe-area-right))",
        paddingBottom: "var(--msh-mobile-safe-area-bottom)",
        paddingLeft: "calc(12px + var(--msh-mobile-safe-area-left))",
        borderTop: `1px solid ${
          colorScheme === "dark"
            ? "var(--mantine-color-dark-4)"
            : "var(--mantine-color-gray-2)"
        }`,
        backgroundColor,
      }}
    >
      <Group h="100%" gap={4} wrap="nowrap" justify="space-between">
        {items.map((item) => {
          const color = item.active
            ? `var(--mantine-color-${item.color}-7)`
            : "var(--mantine-color-dimmed)";
          return (
            <UnstyledButton
              key={item.label}
              onClick={item.onClick}
              onPointerEnter={item.onPrefetch}
              onFocus={item.onPrefetch}
              aria-label={
                item.showUpdateDot ? `${item.label}，有新版本` : item.label
              }
              aria-current={item.active ? "page" : undefined}
              style={{
                flex: 1,
                minWidth: 0,
                height: "100%",
                borderRadius: 8,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 2,
                color,
              }}
            >
              <Indicator
                inline
                color="red"
                size={8}
                offset={2}
                disabled={!item.showUpdateDot}
              >
                {item.icon}
              </Indicator>
              <Text size="xs" fw={item.active ? 700 : 500} lh={1.1}>
                {item.label}
              </Text>
            </UnstyledButton>
          );
        })}
      </Group>
    </Box>
  );
}

export default function AuthedLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { updateAvailable } = useAndroidAppUpdate();
  const {
    token,
    clearToken,
    offline,
    setOffline,
    profile: authProfile,
  } = useAuth();
  const handlePrefetchSettings = useCallback(() => {
    if (!token || offline) {
      return;
    }
    void prefetchSettingsSecurityData(token);
  }, [token, offline]);

  useEffect(() => {
    if (!token || offline || location.pathname === "/app/settings") {
      return;
    }
    const run = () => {
      void prefetchSettingsSecurityData(token, {
        ttlMs: SETTINGS_SECURITY_IDLE_TTL_MS,
      });
    };
    const idleApi = window as Window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout?: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof idleApi.requestIdleCallback === "function") {
      const id = idleApi.requestIdleCallback(run, { timeout: 2500 });
      return () => idleApi.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(run, 1500);
    return () => window.clearTimeout(timer);
  }, [token, offline, location.pathname]);
  // useMantineColorScheme returns the raw setting ("light" | "dark" |
  // "auto"). For visual conditionals like the header background we need
  // the RESOLVED scheme — useComputedColorScheme resolves "auto" against
  // prefers-color-scheme so dark-mode-via-system works correctly.
  const colorScheme = useComputedColorScheme("light");
  const cachedProfile = useMemo(
    () => readCachedMiniProfile(authProfile?.friendCode),
    [authProfile?.friendCode],
  );

  const currentPage = pages.find((p) => p.to === location.pathname);
  useDocumentTitle(currentPage?.title ?? null);

  const handleLogout = () => {
    if (offline) {
      setOffline(false);
    }
    clearToken();
    navigate("/login", { replace: true });
  };

  const profile: MiniProfile | null = offline
    ? cachedProfile
    : authProfile?.profile
      ? {
          avatarUrl: authProfile.profile.avatarUrl,
          username: authProfile.profile.username,
        }
      : authProfile
        ? {
            avatarUrl: cachedProfile?.avatarUrl ?? null,
            username: authProfile.username ?? cachedProfile?.username ?? null,
          }
        : cachedProfile;

  const canvasBg = colorScheme === "dark" ? "#121316" : "#f7f8fa";

  const profileMenuItems = (
    <Menu.Item
      leftSection={<IconSettings size={16} />}
      onMouseEnter={handlePrefetchSettings}
      onFocus={handlePrefetchSettings}
      onClick={() => navigate("/app/settings")}
    >
      网站设置
    </Menu.Item>
  );

  return (
    <AppShell
      header={{ height: "var(--msh-mobile-header-height)" }}
      navbar={{
        width: 220,
        breakpoint: "sm",
        collapsed: { mobile: true },
      }}
      padding={0}
    >
      <AppShell.Header className="msh-safe-header">
        <AppHeader
          profile={profile}
          onLogout={handleLogout}
          offline={offline}
          hideDesktopProfile
          profileMenuItems={profileMenuItems}
        />
      </AppShell.Header>

      <AppShell.Navbar p={0} withBorder>
        <Stack h="100%" gap={0}>
          {/* Top: Navigation links */}
          <Box py="sm" px={0} style={{ flex: 1, overflowY: "auto" }}>
            <Stack gap={2}>
              {pages
                .filter((page) => !page.hidden)
                .map((page) => {
                  const isDisabled = offline && page.to === "/app/sync";
                  const showUpdateDot =
                    updateAvailable && page.to === "/app/settings";
                  const isSettingsLink = page.to === "/app/settings";
                  return (
                    <NavLink
                      key={page.to}
                      component={Link}
                      to={page.to}
                      px="md"
                      label={page.label}
                      onMouseEnter={
                        isSettingsLink ? handlePrefetchSettings : undefined
                      }
                      onFocus={
                        isSettingsLink ? handlePrefetchSettings : undefined
                      }
                      aria-label={
                        showUpdateDot ? `${page.label}，有新版本` : page.label
                      }
                      leftSection={
                        <Indicator
                          inline
                          color="red"
                          size={8}
                          offset={2}
                          disabled={!showUpdateDot}
                        >
                          <ThemeIcon size={28} radius="md" color={page.color}>
                            {page.icon}
                          </ThemeIcon>
                        </Indicator>
                      }
                      active={location.pathname === page.to}
                      style={isDisabled ? { opacity: 0.5 } : undefined}
                    />
                  );
                })}
            </Stack>
          </Box>

          <Box
            h={56}
            px="md"
            style={{
              flexShrink: 0,
              display: "flex",
              alignItems: "center",
              borderTop:
                "1px solid light-dark(var(--mantine-color-gray-2), var(--mantine-color-dark-4))",
            }}
          >
            <HeaderProfileCard
              profile={profile}
              onLogout={handleLogout}
              offline={offline}
              menuItems={profileMenuItems}
              menuPosition="top-start"
              fullWidth
            />
          </Box>
        </Stack>
      </AppShell.Navbar>

      <AppShell.Main
        className="msh-authed-main"
        style={
          {
            display: "flex",
            flexDirection: "column",
            minHeight: "100dvh",
            backgroundColor: canvasBg,
            paddingBottom: "var(--msh-mobile-bottom-nav-height)",
            "--msh-mobile-page-background": canvasBg,
          } as React.CSSProperties
        }
      >
        {currentPage && (
          <Box visibleFrom="sm" pt="lg" pb="xs" px="md">
            <div
              key={location.pathname}
              className="msh-view-enter"
              style={{ maxWidth: 838, margin: "0 auto" }}
            >
              <PageHeader
                title={currentPage.title}
                hideDescriptionOnMobile
              />
            </div>
          </Box>
        )}
        {offline && (
          <Box px="md" pt="md">
            <div style={{ maxWidth: 838, margin: "0 auto" }}>
              <Alert
                variant="light"
                color="yellow"
                icon={<IconInfoCircle size={18} />}
                radius="md"
              >
                当前处于离线模式，仅可查看本地缓存成绩。{" "}
                <Anchor
                  component="button"
                  type="button"
                  size="sm"
                  onClick={() => {
                    setOffline(false);
                    clearToken();
                    navigate("/login", { replace: true });
                  }}
                >
                  前往登录
                </Anchor>
              </Alert>
            </div>
          </Box>
        )}
        <Box p="md">
          <div
            style={{
              maxWidth: 838,
              margin: "0 auto",
              width: "100%",
            }}
          >
            <Outlet />
          </div>
        </Box>
        <IcpFooter />
      </AppShell.Main>
      <MobileBottomNav
        pathname={location.pathname}
        colorScheme={colorScheme}
        updateAvailable={updateAvailable}
        onNavigate={(to) => navigate(to)}
        onPrefetchSettings={handlePrefetchSettings}
      />
    </AppShell>
  );
}
