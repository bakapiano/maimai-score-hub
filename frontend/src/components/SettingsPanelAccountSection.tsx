import {
  Button,
  Collapse,
  Divider,
  Group,
  PasswordInput,
  SimpleGrid,
  Stack,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import {
  IconAlertTriangle,
  IconChevronDown,
  IconUserCog,
} from "@tabler/icons-react";
import { useEffect, useState } from "react";

import { notifications } from "@mantine/notifications";
import { AppCard } from "./AppCard";
import { apiUrl } from "../api/baseUrl";
import { copyTextToClipboard } from "../utils/clipboard";
import { SettingRow, SettingsSectionHeader } from "./SettingsSectionHeader";
import { useAuth } from "../providers/AuthContext";
import { useNavigate } from "react-router-dom";
import { usersApi } from "../api/appClient";
import { PasskeyManagementSection } from "./PasskeyManagementSection";
import { SessionManagementSection } from "./SessionManagementSection";
import dangerClasses from "./SettingsDangerControl.module.css";

type AccountSettingsSectionProps = {
  onClose: () => void;
};

type SaveValidationInput = {
  accountHasPassword: boolean;
  currentPassword: string;
  normalizedUsername: string;
  passwordChanged: boolean;
  trimmedUsername: string;
  usernameChanged: boolean;
};

type PasswordUpdateBody = {
  username?: string;
  currentPassword?: string;
  newPassword?: string;
};

function getSaveValidationError(input: SaveValidationInput) {
  if (!input.usernameChanged && !input.passwordChanged) {
    return { color: "yellow", message: "没有需要保存的更改" };
  }
  if (input.usernameChanged && !input.trimmedUsername) {
    return {
      color: "red",
      title: "用户名不能为空",
      message: "如需修改用户名，请输入 3-32 位英文字母、数字或下划线。",
    };
  }
  if (!input.accountHasPassword && !input.passwordChanged) {
    return {
      color: "red",
      title: "请先设置密码",
      message: "首次设置用户名时也需要同时设置密码。",
    };
  }
  if (input.accountHasPassword && !input.currentPassword) {
    return {
      color: "red",
      title: "请输入当前密码",
      message: "修改用户名或密码需要验证当前密码。",
    };
  }
  return null;
}

function buildPasswordUpdateBody(input: {
  currentPassword: string;
  newPassword: string;
  normalizedUsername: string;
  passwordChanged: boolean;
  usernameChanged: boolean;
}) {
  const body: PasswordUpdateBody = {};
  if (input.usernameChanged && input.normalizedUsername) {
    body.username = input.normalizedUsername;
  }
  if (input.currentPassword) {
    body.currentPassword = input.currentPassword;
  }
  if (input.passwordChanged) {
    body.newPassword = input.newPassword;
  }
  return body;
}

function getResponseMessage(
  responseBody: { message?: string | { message?: string }; error?: string },
  status: number,
) {
  return (
    (typeof responseBody?.message === "object" &&
      responseBody.message?.message) ||
    (typeof responseBody?.message === "string" && responseBody.message) ||
    responseBody?.error ||
    `HTTP ${status}`
  );
}

function clearDeletedAccountStorage() {
  try {
    localStorage.removeItem("netbot_token");
    localStorage.removeItem("netbot_refresh_token");
    localStorage.removeItem("lastFriendCode");
    localStorage.removeItem("lastUsername");
    localStorage.removeItem("pendingLoginJobId");
  } catch {
    // localStorage may be unavailable.
  }
}

function persistLastUsername(username: string) {
  try {
    if (username) {
      localStorage.setItem("lastUsername", username);
    }
  } catch {
    // localStorage may be unavailable.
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

function OfflineAccountActions({
  onClose,
  onLogin,
}: {
  onClose: () => void;
  onLogin: () => void;
}) {
  return (
    <SettingRow
      title="当前处于离线模式"
      description="登录后可同步最新成绩并管理账号安全"
      action={
        <Button
          size="xs"
          variant="default"
          className={dangerClasses.neutralButton}
          onClick={() => {
            onLogin();
            onClose();
          }}
        >
          前往登录
        </Button>
      }
    />
  );
}

function PasswordSettingsForm({
  accountHasPassword,
  accountUsername,
  currentPassword,
  newPassword,
  savingPassword,
  onAccountUsernameChange,
  onCurrentPasswordChange,
  onNewPasswordChange,
  onSavePassword,
}: {
  accountHasPassword: boolean;
  accountUsername: string;
  currentPassword: string;
  newPassword: string;
  savingPassword: boolean;
  onAccountUsernameChange: (value: string) => void;
  onCurrentPasswordChange: (value: string) => void;
  onNewPasswordChange: (value: string) => void;
  onSavePassword: () => void;
}) {
  return (
    <SimpleGrid cols={{ base: 1, sm: accountHasPassword ? 3 : 2 }} spacing="xs">
      <TextInput
        label="自定义用户名"
        placeholder="可选，用于密码登录"
        autoComplete="username"
        value={accountUsername}
        onChange={(event) => onAccountUsernameChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !savingPassword) {
            onSavePassword();
          }
        }}
      />
      {accountHasPassword && (
        <PasswordInput
          label="当前密码"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(event) =>
            onCurrentPasswordChange(event.currentTarget.value)
          }
          onKeyDown={(event) => {
            if (event.key === "Enter" && !savingPassword) {
              onSavePassword();
            }
          }}
          placeholder="修改用户名或密码时必填"
        />
      )}
      <PasswordInput
        label={accountHasPassword ? "新密码" : "设置密码"}
        autoComplete="new-password"
        value={newPassword}
        onChange={(event) => onNewPasswordChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !savingPassword) {
            onSavePassword();
          }
        }}
        placeholder={accountHasPassword ? "不修改密码可留空" : "至少 8 位"}
      />
    </SimpleGrid>
  );
}

function DangerZoneCard({
  deletingAccount,
  onDeleteAccount,
}: {
  deletingAccount: boolean;
  onDeleteAccount: () => void;
}) {
  const [opened, setOpened] = useState(false);

  return (
    <AppCard
      compact
      style={{
        borderColor: opened
          ? "light-dark(var(--mantine-color-red-2), rgba(250, 82, 82, 0.35))"
          : undefined,
        transition: "border-color 160ms ease",
      }}
    >
      <UnstyledButton
        w="100%"
        aria-expanded={opened}
        onClick={() => setOpened((value) => !value)}
      >
        <Group justify="space-between" align="center">
          <SettingsSectionHeader
            icon={<IconAlertTriangle size={16} />}
            title="危险操作"
            color={opened ? "red" : undefined}
          />
          <IconChevronDown
            size={16}
            style={{
              color: opened
                ? "var(--mantine-color-red-6)"
                : "var(--mantine-color-dimmed)",
              transform: opened ? "rotate(180deg)" : "rotate(0deg)",
              transition: "transform 160ms ease, color 160ms ease",
            }}
          />
        </Group>
      </UnstyledButton>
      <Collapse in={opened}>
        <Stack gap="md" pt="md">
          <Divider />
          <SettingRow
            title="删除我的账号"
            description="永久删除账号、全部成绩同步记录与变化历史，操作不可撤销"
            action={
              <Button
                size="xs"
                variant="outline"
                color="red"
                loading={deletingAccount}
                onClick={onDeleteAccount}
              >
                删除账号
              </Button>
            }
          />
        </Stack>
      </Collapse>
    </AppCard>
  );
}

export function AccountSettingsSection({
  onClose,
}: AccountSettingsSectionProps) {
  const { token, clearToken, offline, setOffline, profile, refreshProfile } =
    useAuth();
  const navigate = useNavigate();
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [accountUsername, setAccountUsername] = useState(
    () => profile?.username ?? "",
  );
  const [initialUsername, setInitialUsername] = useState(
    () => profile?.username ?? "",
  );
  const [accountHasPassword, setAccountHasPassword] = useState(
    () => Boolean(profile?.hasPassword),
  );
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [sessionRefreshSignal, setSessionRefreshSignal] = useState(0);

  useEffect(() => {
    if (!token || offline) {
      return;
    }

    let cancelled = false;
    const applyProfile = (
      source: { username?: string | null; hasPassword?: boolean } | null,
    ) => {
      if (cancelled || !source) {
        return;
      }
      const username = source.username ?? "";
      setAccountUsername(username);
      setInitialUsername(username);
      setAccountHasPassword(Boolean(source.hasPassword));
    };

    if (profile) {
      applyProfile(profile);
      return;
    }

    void refreshProfile()
      .then((loaded) => applyProfile(loaded))
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [token, offline, profile, refreshProfile]);

  if (!token && !offline) {
    return null;
  }

  const handleDeleteAccount = async () => {
    if (!token) {
      return;
    }
    const confirmed = window.confirm(
      "确定要永久删除你的账号和所有相关数据吗？\n\n此操作不可撤销。",
    );
    if (!confirmed) {
      return;
    }
    const sure = window.confirm(
      "再次确认：删除后你的成绩同步记录、变化历史和所有更新任务都会一并消失。\n\n继续？",
    );
    if (!sure) {
      return;
    }

    setDeletingAccount(true);
    try {
      const res = await fetch(apiUrl("/me"), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const text = await res.text();
      const json = text ? JSON.parse(text) : null;
      if (!res.ok) {
        notifications.show({
          color: "red",
          title: "删除失败",
          message: json?.message ?? json?.error ?? `HTTP ${res.status}`,
        });
        return;
      }
      notifications.show({
        color: "green",
        title: "账号已删除",
        message: "账号及全部关联数据已清除。",
      });
      clearDeletedAccountStorage();
      clearToken({ revoke: false });
      onClose();
      navigate("/login", { replace: true });
    } catch (err) {
      notifications.show({
        color: "red",
        title: "删除失败",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDeletingAccount(false);
    }
  };

  const handleLogout = () => {
    if (offline) {
      setOffline(false);
    }
    clearToken();
    onClose();
    navigate("/login", { replace: true });
  };

  const handleSavePassword = async () => {
    if (!token) {
      return;
    }

    const trimmedUsername = accountUsername.trim();
    const normalizedUsername = trimmedUsername.toLowerCase();
    const usernameChanged = normalizedUsername !== initialUsername;
    const passwordChanged = newPassword.length > 0;
    const validationError = getSaveValidationError({
      accountHasPassword,
      currentPassword,
      normalizedUsername,
      passwordChanged,
      trimmedUsername,
      usernameChanged,
    });

    if (validationError) {
      notifications.show(validationError);
      return;
    }

    setSavingPassword(true);
    try {
      const res = await usersApi.setPassword({
        headers: { authorization: `Bearer ${token}` },
        body: buildPasswordUpdateBody({
          currentPassword,
          newPassword,
          normalizedUsername,
          passwordChanged,
          usernameChanged,
        }),
      });

      if (res.status !== 200) {
        const responseBody = res.body as {
          message?: string | { message?: string };
          error?: string;
        };
        notifications.show({
          color: "red",
          title: "保存失败",
          message: getResponseMessage(responseBody, res.status),
        });
        return;
      }

      const responseBody = res.body as {
        username?: string | null;
        hasPassword?: boolean;
      };
      const savedUsername = responseBody.username ?? "";
      setAccountUsername(savedUsername);
      setInitialUsername(savedUsername);
      setAccountHasPassword(!!responseBody.hasPassword);
      persistLastUsername(savedUsername);
      setCurrentPassword("");
      setNewPassword("");
      if (passwordChanged) {
        setSessionRefreshSignal((n) => n + 1);
      }
      void refreshProfile({ force: true }).catch(() => undefined);
      notifications.show({
        color: "green",
        message: passwordChanged
          ? "密码已更新，其他登录设备已自动下线"
          : "账号登录设置已保存",
      });
    } catch (err) {
      notifications.show({
        color: "red",
        title: "保存失败",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSavingPassword(false);
    }
  };

  const goToLogin = () => {
    setOffline(false);
    navigate("/login", { replace: true });
  };

  return (
    <>
      <AppCard compact>
        <Stack gap="md">
          <Group justify="space-between" align="center" gap="xs">
            <SettingsSectionHeader
              icon={<IconUserCog size={16} />}
              title="账号与安全"
            />
            {!offline && (
              <Button
                size="xs"
                variant="default"
                className={dangerClasses.neutralButton}
                loading={savingPassword}
                onClick={handleSavePassword}
              >
                保存登录设置
              </Button>
            )}
          </Group>
          {offline ? (
            <OfflineAccountActions onClose={onClose} onLogin={goToLogin} />
          ) : (
            <Stack gap="md">
              <PasswordSettingsForm
                accountHasPassword={accountHasPassword}
                accountUsername={accountUsername}
                currentPassword={currentPassword}
                newPassword={newPassword}
                savingPassword={savingPassword}
                onAccountUsernameChange={setAccountUsername}
                onCurrentPasswordChange={setCurrentPassword}
                onNewPasswordChange={setNewPassword}
                onSavePassword={handleSavePassword}
              />
              <PasskeyManagementSection
                token={token!}
                hasPassword={accountHasPassword}
              />
              <SessionManagementSection
                token={token!}
                refreshSignal={sessionRefreshSignal}
              />
              <Divider />
              <SettingRow
                title="快速登录链接"
                description="复制带好友码的登录直达链接，换设备时免手动输入"
                action={
                  <Button
                    size="xs"
                    variant="default"
                    className={dangerClasses.neutralButton}
                    onClick={copyQuickLoginLink}
                  >
                    复制链接
                  </Button>
                }
              />
              <Divider />
              <SettingRow
                title="退出当前账号"
                description="退出后需重新登录以同步最新成绩"
                action={
                  <Button
                    size="xs"
                    variant="default"
                    className={dangerClasses.outlineDanger}
                    onClick={handleLogout}
                  >
                    退出登录
                  </Button>
                }
              />
            </Stack>
          )}
        </Stack>
      </AppCard>
      {token && !offline && (
        <DangerZoneCard
          deletingAccount={deletingAccount}
          onDeleteAccount={handleDeleteAccount}
        />
      )}
    </>
  );
}
