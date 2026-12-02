import { Avatar, Group, Menu, Text, UnstyledButton } from "@mantine/core";
import { IconCopy, IconLogin, IconLogout } from "@tabler/icons-react";
import type { ReactNode, SyntheticEvent } from "react";

import { copyTextToClipboard } from "../utils/clipboard";
import { normalizeMaimaiImgUrl } from "../utils/maimaiImages";
import { notifications } from "@mantine/notifications";
import { useNavigate } from "react-router-dom";

export type MiniProfile = {
  avatarUrl: string | null;
  username: string | null;
};

type Props = {
  profile: MiniProfile | null;
};

type HeaderProps = Props & {
  onLogout?: () => void;
  offline?: boolean;
  menuItems?: ReactNode;
  menuPosition?: "bottom-end" | "bottom-start" | "top-start";
  showUsernameOnMobile?: boolean;
  fullWidth?: boolean;
};

const AVATAR_PLACEHOLDER_SRC = "/avatar-placeholder.svg";

function getAvatarSrc(profile: MiniProfile | null) {
  return profile?.avatarUrl
    ? normalizeMaimaiImgUrl(profile.avatarUrl)
    : AVATAR_PLACEHOLDER_SRC;
}

function handleAvatarImageError(event: SyntheticEvent<HTMLImageElement>) {
  const img = event.currentTarget;
  const placeholderUrl = new URL(AVATAR_PLACEHOLDER_SRC, window.location.origin)
    .href;
  if (img.src !== placeholderUrl) {
    img.src = AVATAR_PLACEHOLDER_SRC;
  }
}

function copyQuickLoginLink() {
  const friendCode = localStorage.getItem("lastFriendCode");
  if (!friendCode) {
    notifications.show({
      title: "无法生成链接",
      message: "未找到好友码信息",
      color: "red",
    });
    return;
  }
  const url = `${window.location.origin}/login?friendCode=${friendCode}`;
  void copyTextToClipboard(url).then((copied) => {
    notifications.show(
      copied
        ? {
            title: "链接已复制",
            message: "从此链接进入可自动填写好友码",
            color: "teal",
          }
        : {
            title: "复制失败",
            message: "当前浏览器不支持自动复制",
            color: "red",
          },
    );
  });
}

function ProfileTriggerContent({
  profile,
  fallbackName,
  showUsernameOnMobile,
  fullWidth,
}: {
  profile: MiniProfile | null;
  fallbackName: string;
  showUsernameOnMobile: boolean;
  fullWidth: boolean;
}) {
  return (
    <Group gap="xs" wrap="nowrap">
      <Avatar
        src={getAvatarSrc(profile)}
        alt={profile?.username ?? "avatar"}
        size={36}
        radius="0"
        imageProps={{
          referrerPolicy: "no-referrer",
          onError: handleAvatarImageError,
          style: { transformOrigin: "center" },
        }}
      />
      <Text
        size="sm"
        fw={500}
        lineClamp={1}
        style={{ maxWidth: fullWidth ? undefined : 120, minWidth: 0 }}
        visibleFrom={showUsernameOnMobile ? undefined : "sm"}
      >
        {profile?.username ?? fallbackName}
      </Text>
    </Group>
  );
}

// Compact version for header / sidebar with dropdown menu
export function HeaderProfileCard({
  profile,
  onLogout,
  offline,
  menuItems,
  menuPosition = "bottom-end",
  showUsernameOnMobile = false,
  fullWidth = false,
}: HeaderProps) {
  const navigate = useNavigate();
  const triggerStyle = fullWidth
    ? {
        display: "flex",
        alignItems: "center",
        width: "100%",
        padding: "0 12px",
        borderRadius: 8,
      }
    : {
        display: "flex",
        alignItems: "center",
      };

  if (offline) {
    return (
      <Menu shadow="md" width={190} position={menuPosition}>
        <Menu.Target>
          <UnstyledButton style={triggerStyle}>
            <ProfileTriggerContent
              profile={profile}
              fallbackName="离线模式"
              showUsernameOnMobile={showUsernameOnMobile}
              fullWidth={fullWidth}
            />
          </UnstyledButton>
        </Menu.Target>

        <Menu.Dropdown>
          {menuItems}
          {menuItems ? <Menu.Divider /> : null}
          <Menu.Item
            leftSection={<IconLogin size={16} />}
            onClick={() => {
              onLogout?.();
              navigate("/login", { replace: true });
            }}
          >
            前往登录
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    );
  }

  return (
    <Menu shadow="md" width={190} position={menuPosition}>
      <Menu.Target>
        <UnstyledButton style={triggerStyle}>
          <ProfileTriggerContent
            profile={profile}
            fallbackName="我的账号"
            showUsernameOnMobile={showUsernameOnMobile}
            fullWidth={fullWidth}
          />
        </UnstyledButton>
      </Menu.Target>

      <Menu.Dropdown>
        {menuItems}
        {menuItems ? <Menu.Divider /> : null}
        {!menuItems && (
          <Menu.Item
            leftSection={<IconCopy size={16} />}
            onClick={copyQuickLoginLink}
          >
            快速登录链接
          </Menu.Item>
        )}
        <Menu.Item
          color="red"
          leftSection={<IconLogout size={16} />}
          onClick={onLogout}
        >
          退出登录
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
