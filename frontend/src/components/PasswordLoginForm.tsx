import {
  Anchor,
  Button,
  Group,
  Paper,
  PasswordInput,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconId,
  IconInfoCircle,
  IconLogin2,
  IconPassword,
  IconUser,
  IconUserPlus,
} from "@tabler/icons-react";
import { useMemo, useState } from "react";

import { authApi } from "../api/appClient";
import { formatRequestErrorMessage } from "../utils/fetch";
import { recordAnalyticsEvent } from "../utils/observability";
import {
  validatePasswordLoginInput,
  type PasswordLoginIdentifier,
} from "../utils/passwordLoginValidation";
import { LoginOptionCard } from "./LoginOptionCard";

const PASSWORD_LOGIN_IDENTIFIER_KEY = "passwordLoginIdentifier";

function readPasswordLoginIdentifier(): PasswordLoginIdentifier {
  try {
    const cached = localStorage.getItem(PASSWORD_LOGIN_IDENTIFIER_KEY);
    return cached === "friendCode" || cached === "username"
      ? cached
      : "username";
  } catch {
    return "username";
  }
}

function persistPasswordLoginIdentifier(identifier: PasswordLoginIdentifier) {
  try {
    localStorage.setItem(PASSWORD_LOGIN_IDENTIFIER_KEY, identifier);
  } catch {
    // localStorage may be unavailable.
  }
}

function readStoredString(key: string): string {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function extractApiErrorMessage(body: unknown, status: number): string {
  const parsed = body as {
    message?: string | { message?: string };
    error?: string;
  } | null;
  if (typeof parsed?.message === "object" && parsed.message?.message) {
    return parsed.message.message;
  }
  if (typeof parsed?.message === "string" && parsed.message) {
    return parsed.message;
  }
  if (typeof parsed?.error === "string" && parsed.error) {
    return parsed.error;
  }
  return `HTTP ${status}`;
}

export interface PasswordLoginFormProps {
  disabled: boolean;
  onBusyChange?: (busy: boolean) => void;
  onSuccess: (input: {
    token: string;
    refreshToken: string | null;
    user?: { friendCode?: string; username?: string | null };
  }) => void;
  onGoToRegister: (options?: {
    friendCode?: string;
    source?: "button" | "error_recovery";
  }) => void;
}

function PasswordLoginNotice({
  disabled,
  onGoToRegister,
}: {
  disabled: boolean;
  onGoToRegister: () => void;
}) {
  return (
    <Paper
      radius="md"
      px="sm"
      py={8}
      style={{
        backgroundColor: "var(--mantine-color-blue-light)",
        color: "var(--mantine-color-blue-light-color)",
      }}
    >
      <Group gap={8} wrap="nowrap" align="center">
        <IconInfoCircle size={16} style={{ flexShrink: 0 }} />
        <Text size="sm" lh={1.45} c="var(--mantine-color-text)">
          本站账号与水鱼查分器、落雪查分器不互通，首次使用请先{" "}
          <Anchor
            component="button"
            type="button"
            size="sm"
            fw={600}
            disabled={disabled}
            onClick={onGoToRegister}
          >
            注册
          </Anchor>
        </Text>
      </Group>
    </Paper>
  );
}

export function PasswordLoginForm({
  disabled,
  onBusyChange,
  onSuccess,
  onGoToRegister,
}: PasswordLoginFormProps) {
  const [identifierType, setIdentifierType] = useState<PasswordLoginIdentifier>(
    () => readPasswordLoginIdentifier(),
  );
  const [friendCode, setFriendCode] = useState(() =>
    readStoredString("lastFriendCode"),
  );
  const [username, setUsername] = useState(() =>
    readStoredString("lastUsername"),
  );
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [prefillFriendCode, setPrefillFriendCode] = useState<
    string | undefined
  >(undefined);

  const controlsDisabled = disabled || loading;

  const canSubmit = useMemo(() => {
    const identifier =
      identifierType === "friendCode" ? friendCode.trim() : username.trim();
    return identifier.length > 0 && password.length > 0 && !controlsDisabled;
  }, [identifierType, friendCode, username, password, controlsDisabled]);

  const selectIdentifier = (next: PasswordLoginIdentifier) => {
    setIdentifierType(next);
    persistPasswordLoginIdentifier(next);
    setPrefillFriendCode(undefined);
  };

  const handleSubmit = async () => {
    const validation = validatePasswordLoginInput({
      identifierType,
      friendCode,
      username,
      password,
    });
    if (!validation.ok) {
      setPrefillFriendCode(
        validation.suggestFriendCodeIdentifier ? username.trim() : undefined,
      );
      recordAnalyticsEvent("login_failed", {
        method: "password",
        reason: validation.code,
        identifierType,
      });
      notifications.show({
        title: "密码登录失败",
        message: validation.message,
        color: "red",
      });
      return;
    }

    setLoading(true);
    onBusyChange?.(true);
    setPrefillFriendCode(undefined);
    try {
      const res = await authApi.passwordLogin({
        body: {
          ...(identifierType === "friendCode"
            ? { friendCode: friendCode.trim() }
            : { username: username.trim() }),
          password,
        },
      });

      if (res.status === 200 && res.body?.token) {
        const user = res.body.user as
          | { friendCode?: string; username?: string | null }
          | undefined;
        setPassword("");
        onSuccess({
          token: String(res.body.token),
          refreshToken:
            typeof res.body.refreshToken === "string"
              ? res.body.refreshToken
              : null,
          user,
        });
        return;
      }

      const message = extractApiErrorMessage(res.body, res.status);
      const isCredentials = res.status === 401;
      setPrefillFriendCode(
        identifierType === "friendCode" ? friendCode.trim() : undefined,
      );
      recordAnalyticsEvent("login_failed", {
        method: "password",
        statusCode: res.status,
        reason: isCredentials ? "invalid_credentials" : `http_${res.status}`,
        identifierType,
      });
      notifications.show({
        title: "密码登录失败",
        message,
        color: "red",
      });
    } catch (err) {
      const message = formatRequestErrorMessage(err);
      recordAnalyticsEvent("login_failed", {
        method: "password",
        errorClass: err instanceof Error ? err.name : "Error",
        reason: "network_error",
        identifierType,
      });
      notifications.show({
        title: "密码登录失败",
        message,
        color: "red",
      });
    } finally {
      setLoading(false);
      onBusyChange?.(false);
    }
  };

  return (
    <Stack gap="md">
      <Stack gap={6}>
        <Text size="sm" fw={500}>
          账号类型
        </Text>
        <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="xs">
          <LoginOptionCard
            active={identifierType === "username"}
            disabled={controlsDisabled}
            icon={<IconUser size={18} />}
            label="用户名"
            onClick={() => selectIdentifier("username")}
          />
          <LoginOptionCard
            active={identifierType === "friendCode"}
            disabled={controlsDisabled}
            icon={<IconId size={18} />}
            label="好友码"
            onClick={() => selectIdentifier("friendCode")}
          />
        </SimpleGrid>
      </Stack>

      {identifierType === "friendCode" ? (
        <TextInput
          label="好友码"
          placeholder="15 位好友码"
          inputMode="numeric"
          autoComplete="username"
          leftSection={<IconId size={16} />}
          value={friendCode}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (/^\d*$/.test(value) && value.length <= 15) {
              setFriendCode(value);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canSubmit) {
              void handleSubmit();
            }
          }}
          disabled={controlsDisabled}
          error={
            friendCode && friendCode.length !== 15
              ? "好友码必须是 15 位数字"
              : null
          }
        />
      ) : (
        <TextInput
          label="用户名"
          placeholder="本站自定义用户名"
          autoComplete="username"
          leftSection={<IconUser size={16} />}
          value={username}
          onChange={(e) => {
            setUsername(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canSubmit) {
              void handleSubmit();
            }
          }}
          disabled={controlsDisabled}
        />
      )}

      <PasswordInput
        label="密码"
        placeholder="本站密码（8 位以上）"
        autoComplete="current-password"
        leftSection={<IconPassword size={16} />}
        value={password}
        onChange={(event) => {
          setPassword(event.currentTarget.value);
        }}
        disabled={controlsDisabled}
        onKeyDown={(event) => {
          if (event.key === "Enter" && canSubmit) {
            void handleSubmit();
          }
        }}
      />

      <PasswordLoginNotice
        disabled={controlsDisabled}
        onGoToRegister={() => onGoToRegister({ source: "button" })}
      />

      <Group grow w="100%" gap="sm">
        <Button
          className="msh-login-submit"
          onClick={() => void handleSubmit()}
          disabled={!canSubmit}
          loading={loading}
          leftSection={<IconLogin2 size={16} />}
        >
          密码登录
        </Button>
        <Button
          variant="outline"
          color="gray"
          disabled={controlsDisabled}
          leftSection={<IconUserPlus size={16} />}
          onClick={() =>
            onGoToRegister({
              friendCode: prefillFriendCode,
              source: prefillFriendCode ? "error_recovery" : "button",
            })
          }
        >
          注册账号
        </Button>
      </Group>
    </Stack>
  );
}
