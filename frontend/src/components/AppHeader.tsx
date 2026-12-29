import {
  Box,
  Group,
  Image,
  Text,
  UnstyledButton,
  useComputedColorScheme,
} from "@mantine/core";
import { IconHelpCircle } from "@tabler/icons-react";
import { type ReactNode, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { syncAndroidStatusBar } from "../features/android-update/androidSystemBar";
import { cssColorToOpaqueHex } from "../features/android-update/androidSystemBarColor";
import { HeaderProfileCard, type MiniProfile } from "./MiniProfileCard";
import classes from "./AppHeader.module.css";
import { cdnUrl } from "../api/cdnUrl";

type AppHeaderProps = {
  profile?: MiniProfile | null;
  onLogout?: () => void;
  showProfile?: boolean;
  hideDesktopProfile?: boolean;
  rightSection?: ReactNode;
  profileMenuItems?: ReactNode;
  offline?: boolean;
  title?: string;
};

export function AppHeader({
  profile,
  onLogout,
  showProfile = true,
  hideDesktopProfile = false,
  rightSection,
  profileMenuItems,
  offline,
  title = "maimai score hub",
}: AppHeaderProps) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isAboutPage = pathname === "/about" || pathname === "/app/about";
  const colorScheme = useComputedColorScheme("light");
  const headerAnchorRef = useRef<HTMLDivElement>(null);

  const helpButton = !isAboutPage ? (
    <UnstyledButton
      type="button"
      className={classes.helpButton}
      aria-label="获得帮助"
      onClick={() => navigate("/about")}
    >
      <IconHelpCircle size={15} stroke={2} />
      <span>帮助</span>
    </UnstyledButton>
  ) : null;

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const header = headerAnchorRef.current?.closest<HTMLElement>(
        ".msh-safe-header",
      );
      if (header) {
        const backgroundColor = cssColorToOpaqueHex(
          window.getComputedStyle(header).backgroundColor,
        );
        if (backgroundColor) {
          let themeMeta = document.querySelector<HTMLMetaElement>(
            'meta[name="theme-color"]',
          );
          if (!themeMeta) {
            themeMeta = document.createElement("meta");
            themeMeta.name = "theme-color";
            document.head.appendChild(themeMeta);
          }
          themeMeta.content = backgroundColor;
        }
        syncAndroidStatusBar(header, colorScheme === "light");
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [colorScheme]);

  return (
    <>
      <Group
        ref={headerAnchorRef}
        h="100%"
        px="md"
        justify="space-between"
        wrap="nowrap"
        visibleFrom="sm"
        style={{ flexWrap: "nowrap", overflow: "hidden" }}
      >
        <UnstyledButton
          type="button"
          className={`${classes.brandButton} msh-wco-no-drag`}
          onClick={() => navigate("/")}
        >
          <Box className={classes.brandIcon}>
            <Image
              src={cdnUrl("/favicon.webp")}
              alt="app icon"
              w="100%"
              h="100%"
              fit="cover"
              style={{
                transformOrigin: "center",
              }}
            />
          </Box>
          <Text
            fw={700}
            lineClamp={1}
            className={classes.brandTitle}
            style={{ minWidth: 0 }}
          >
            {title}
          </Text>
        </UnstyledButton>
        <Group
          gap="xs"
          wrap="nowrap"
          className="msh-wco-no-drag"
          style={{ flexShrink: 0 }}
        >
          {rightSection ??
            (showProfile ? (
              hideDesktopProfile ? null : (
                <HeaderProfileCard
                  profile={profile ?? null}
                  onLogout={onLogout}
                  offline={offline}
                  menuItems={profileMenuItems}
                />
              )
            ) : (
              helpButton
            ))}
        </Group>
      </Group>

      <Group
        h="100%"
        px="md"
        gap="xs"
        align="center"
        justify="space-between"
        wrap="nowrap"
        hiddenFrom="sm"
        style={{ overflow: "hidden" }}
      >
        <Box
          style={{
            minWidth: 0,
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
          }}
        >
          {rightSection ??
            (showProfile ? (
              <HeaderProfileCard
                profile={profile ?? null}
                onLogout={onLogout}
                offline={offline}
                menuItems={profileMenuItems}
                menuPosition="bottom-start"
                showUsernameOnMobile
              />
            ) : (
              <UnstyledButton
                type="button"
                className={`${classes.brandButton} msh-wco-no-drag`}
                onClick={() => navigate("/")}
              >
                <Box w={32} h={32} style={{ flexShrink: 0 }}>
                  <Image
                    src={cdnUrl("/favicon.webp")}
                    alt=""
                    width={32}
                    height={32}
                    radius="sm"
                    fit="cover"
                  />
                </Box>
                <Text fw={700} lineClamp={1} style={{ minWidth: 0 }}>
                  {title}
                </Text>
              </UnstyledButton>
            ))}
        </Box>
        {!rightSection ? helpButton : null}
      </Group>
    </>
  );
}
