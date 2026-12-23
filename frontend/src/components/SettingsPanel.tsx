import {
  Box,
  Button,
  Divider,
  Group,
  SegmentedControl,
  Stack,
  useMantineColorScheme,
} from "@mantine/core";
import {
  IconDeviceDesktop,
  IconMoon,
  IconSettings,
  IconSun,
} from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";

import { AccountSettingsSection } from "./SettingsPanelAccountSection";
import { AppCard } from "./AppCard";
import { PAGE_CARD_GAP } from "../theme";
import { StatsCardSettingsSection } from "./StatsCardSettingsSection";
import { InstallAppButton } from "./InstallAppButton";
import { SettingRow, SettingsSectionHeader } from "./SettingsSectionHeader";
import { usePwaInstall } from "../hooks/usePwaInstall";
import { AndroidAppUpdatePanel } from "../features/android-update/AndroidAppUpdatePanel";
import { useAndroidAppUpdate } from "../features/android-update/AndroidAppUpdateContext";
import controlClasses from "./SettingsDangerControl.module.css";

function AppearanceControl({
  colorScheme,
  onChange,
}: {
  colorScheme: string;
  onChange: (value: "light" | "dark" | "auto") => void;
}) {
  return (
    <SegmentedControl
      size="xs"
      w={{ base: "100%", sm: 248 }}
      value={colorScheme}
      onChange={(value) => onChange(value as "light" | "dark" | "auto")}
      data={[
        {
          value: "light",
          label: (
            <Group gap={5} justify="center" wrap="nowrap">
              <IconSun size={14} />
              <span style={{ whiteSpace: "nowrap" }}>浅色</span>
            </Group>
          ),
        },
        {
          value: "dark",
          label: (
            <Group gap={5} justify="center" wrap="nowrap">
              <IconMoon size={14} />
              <span style={{ whiteSpace: "nowrap" }}>深色</span>
            </Group>
          ),
        },
        {
          value: "auto",
          label: (
            <Group gap={5} justify="center" wrap="nowrap">
              <IconDeviceDesktop size={14} />
              <span style={{ whiteSpace: "nowrap" }}>跟随系统</span>
            </Group>
          ),
        },
      ]}
    />
  );
}

function InstallAppSettingRow() {
  const { status } = usePwaInstall();

  if (status !== "prompt" && status !== "ios") {
    return null;
  }

  return (
    <>
      <Divider />
      <SettingRow
        title="安装到桌面 / 主屏幕"
        description={
          status === "ios"
            ? "在 Safari 点击底部分享按钮，选择“添加到主屏幕”"
            : "以独立应用窗口运行，支持离线查看已缓存成绩"
        }
        action={
          status === "prompt" ? (
            <InstallAppButton
              size="xs"
              variant="default"
              className={controlClasses.neutralButton}
              hideIcon
            />
          ) : null
        }
      />
    </>
  );
}

function preserveSessionCache() {
  const token = localStorage.getItem("netbot_token");
  const refreshToken = localStorage.getItem("netbot_refresh_token");
  const offlineMode = localStorage.getItem("offline_mode");
  const cachedProfile = localStorage.getItem("offline_cache_profile");
  const cachedSync = localStorage.getItem("offline_cache_sync_latest");

  localStorage.clear();
  if (token) {
    localStorage.setItem("netbot_token", token);
  }
  if (refreshToken) {
    localStorage.setItem("netbot_refresh_token", refreshToken);
  }
  if (offlineMode) {
    localStorage.setItem("offline_mode", offlineMode);
  }
  if (cachedProfile) {
    localStorage.setItem("offline_cache_profile", cachedProfile);
  }
  if (cachedSync) {
    localStorage.setItem("offline_cache_sync_latest", cachedSync);
  }
}

export function SettingsContent({
  onClose = () => {},
}: {
  onClose?: () => void;
}) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const [clearing, setClearing] = useState(false);
  const { available: androidAppUpdateAvailable } = useAndroidAppUpdate();

  const handleClearCache = () => {
    setClearing(true);
    try {
      preserveSessionCache();
      window.location.reload();
    } catch (err) {
      console.error("Failed to clear cache", err);
      setClearing(false);
    }
  };

  return (
    <Box style={{ height: "100%" }}>
      <Stack gap={PAGE_CARD_GAP} mx="auto" w="100%">
        <AppCard compact>
          <Stack gap="md">
            <SettingsSectionHeader
              icon={<IconSettings size={16} />}
              title="通用与应用"
            />

            <SettingRow
              title="外观主题"
              description="切换浅色、深色或跟随系统外观"
              action={
                <AppearanceControl
                  colorScheme={colorScheme}
                  onChange={setColorScheme}
                />
              }
            />

            <Divider />

            <StatsCardSettingsSection />

            {!androidAppUpdateAvailable ? <InstallAppSettingRow /> : null}

            <Divider />

            <SettingRow
              title="本地缓存"
              description="清除曲库别名与页面缓存，不会退出当前登录状态"
              action={
                <Button
                  size="xs"
                  variant="default"
                  className={controlClasses.neutralButton}
                  onClick={handleClearCache}
                  loading={clearing}
                >
                  清除缓存
                </Button>
              }
            />

            <Divider />

            <SettingRow
              title="关于网站"
              description="项目说明、常见问题与更新日志"
              action={
                <Button
                  size="xs"
                  variant="default"
                  className={controlClasses.neutralButton}
                  component={Link}
                  to="/app/about"
                >
                  查看详情
                </Button>
              }
            />
          </Stack>
        </AppCard>

        {androidAppUpdateAvailable ? <AndroidAppUpdatePanel /> : null}

        <AccountSettingsSection onClose={onClose} />
      </Stack>
    </Box>
  );
}
