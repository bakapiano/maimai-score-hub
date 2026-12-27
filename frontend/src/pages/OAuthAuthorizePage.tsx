import {
  Alert,
  AppShell,
  Avatar,
  Badge,
  Box,
  Button,
  Center,
  Container,
  Divider,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconCheck,
  IconExternalLink,
  IconShieldCheck,
  IconSwitchHorizontal,
  IconUser,
} from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { apiUrl } from "../api/baseUrl";
import { AppCard } from "../components/AppCard";
import { AppHeader } from "../components/AppHeader";
import { IcpFooter } from "../components/IcpFooter";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useAuth, type AuthProfile } from "../providers/AuthContext";
import { refreshSessionTokens } from "../utils/authSession";
import { formatRequestErrorMessage } from "../utils/fetch";
import { savePostLoginRedirect } from "../utils/postLoginRedirect";

type OAuthScopeDescriptor = {
  id: string;
  label: string;
  description: string;
};

type OAuthClientMetadata = {
  clientId: string;
  name: string;
  description: string;
  homepageUrl?: string;
  redirectUri: string;
  scopes: OAuthScopeDescriptor[];
};

type OAuthErrorPayload = {
  error?: string;
  error_description?: string;
  message?: string | string[];
};

type OAuthAuthorizeResponse = {
  code: string;
  state: string | null;
  redirectUrl: string;
};

type OAuthSyncStatus = "syncing" | "idle" | "never_synced";

type OAuthSyncStatusResponse = {
  hasScores: boolean;
  syncStatus: OAuthSyncStatus;
};

type ParsedOAuthQuery = {
  clientId: string;
  redirectUri: string;
  responseType: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
};

function parseOAuthQuery(searchParams: URLSearchParams): ParsedOAuthQuery {
  return {
    clientId: searchParams.get("client_id")?.trim() ?? "",
    redirectUri: searchParams.get("redirect_uri")?.trim() ?? "",
    responseType: searchParams.get("response_type")?.trim() ?? "",
    scope: searchParams.get("scope")?.trim() ?? "",
    state: searchParams.get("state") ?? "",
    codeChallenge: searchParams.get("code_challenge")?.trim() ?? "",
    codeChallengeMethod:
      searchParams.get("code_challenge_method")?.trim() ?? "",
  };
}

function validateOAuthQuery(q: ParsedOAuthQuery): string | null {
  if (!q.clientId) {
    return "缺少 client_id 参数";
  }
  if (!q.redirectUri) {
    return "缺少 redirect_uri 参数";
  }
  if (q.responseType !== "code") {
    return "仅支持 response_type=code 授权模式";
  }
  if (q.codeChallengeMethod !== "S256") {
    return "缺少或不支持的 PKCE code_challenge_method（仅支持 S256）";
  }
  if (!q.codeChallenge) {
    return "缺少 PKCE code_challenge 参数";
  }
  return null;
}

function extractApiError(
  payload: OAuthErrorPayload | null,
  fallback: string,
): string {
  if (!payload) {
    return fallback;
  }
  if (
    typeof payload.error_description === "string" &&
    payload.error_description.trim()
  ) {
    return payload.error_description.trim();
  }
  if (typeof payload.message === "string" && payload.message.trim()) {
    return payload.message.trim();
  }
  if (Array.isArray(payload.message) && payload.message.length > 0) {
    return String(payload.message[0]);
  }
  if (typeof payload.error === "string" && payload.error.trim()) {
    return payload.error.trim();
  }
  return fallback;
}

function formatRedirectOrigin(redirectUri: string): string {
  try {
    const parsed = new URL(redirectUri);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return redirectUri;
  }
}

async function submitOAuthApproval(
  token: string,
  payload: Record<string, string>,
): Promise<
  | { kind: "redirect"; redirectUrl: string }
  | { kind: "unauthorized" }
  | { kind: "error"; message: string }
> {
  const postAuthorize = (bearerToken: string) =>
    fetch(apiUrl("/oauth/authorize"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify(payload),
    });

  let res = await postAuthorize(token);
  if (res.status === 401) {
    const refreshed = await refreshSessionTokens();
    if (refreshed) {
      res = await postAuthorize(refreshed);
    }
  }
  if (res.status === 401) {
    return { kind: "unauthorized" };
  }

  const text = await res.text();
  const data = text
    ? (JSON.parse(text) as OAuthAuthorizeResponse & OAuthErrorPayload)
    : null;

  if (!res.ok || !data?.redirectUrl) {
    return {
      kind: "error",
      message: extractApiError(data, `授权失败（HTTP ${res.status}）`),
    };
  }
  return { kind: "redirect", redirectUrl: data.redirectUrl };
}

async function fetchOAuthSyncStatus(
  token: string,
  signal: AbortSignal,
): Promise<OAuthSyncStatusResponse | null> {
  const getStatus = (bearerToken: string) =>
    fetch(apiUrl("/oauth/sync-status"), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
      signal,
    });

  let res = await getStatus(token);
  if (res.status === 401) {
    const refreshed = await refreshSessionTokens();
    if (refreshed) {
      res = await getStatus(refreshed);
    }
  }
  if (!res.ok) {
    return null;
  }
  return (await res.json()) as OAuthSyncStatusResponse;
}

function OAuthInvalidView({
  message,
  onGoHome,
}: {
  message: string;
  onGoHome: () => void;
}) {
  return (
    <Stack gap="md">
      <Group gap="sm">
        <ThemeIcon color="red" variant="light" size="lg" radius="md">
          <IconAlertCircle size={20} />
        </ThemeIcon>
        <Box>
          <Title order={4}>授权请求无效</Title>
          <Text size="xs" c="dimmed">
            请从受信任的应用重新发起授权
          </Text>
        </Box>
      </Group>

      <Alert color="red" variant="light" icon={<IconAlertCircle size={16} />}>
        {message}
      </Alert>

      <Group justify="flex-end">
        <Button variant="default" onClick={onGoHome}>
          返回主页
        </Button>
      </Group>
    </Stack>
  );
}

function OAuthConsentView({
  clientInfo,
  profile,
  syncNotice,
  submitting,
  submitError,
  onSwitchAccount,
  onCancel,
  onApprove,
}: {
  clientInfo: OAuthClientMetadata;
  profile: AuthProfile | null;
  syncNotice: "syncing" | "ready" | "never_synced" | null;
  submitting: boolean;
  submitError: string | null;
  onSwitchAccount: () => void;
  onCancel: () => void;
  onApprove: () => void;
}) {
  const displayName =
    profile?.profile?.username ||
    profile?.username ||
    profile?.friendCode ||
    "已登录账号";
  const rating =
    typeof profile?.profile?.rating === "number"
      ? profile.profile.rating
      : null;

  return (
    <Stack gap="md">
      <Group gap="sm" align="flex-start" wrap="nowrap">
        <ThemeIcon color="blue" variant="light" size={44} radius="md">
          <IconShieldCheck size={24} />
        </ThemeIcon>
        <Box style={{ flex: 1, minWidth: 0 }}>
          <Group gap="xs" wrap="wrap">
            <Title order={4}>{clientInfo.name}</Title>
            <Badge size="xs" variant="light" color="blue">
              OAuth 2.0 PKCE
            </Badge>
          </Group>
          <Text size="sm" c="dimmed" mt={2}>
            {clientInfo.description || "请求访问你的 maimai Score Hub 账号"}
          </Text>
        </Box>
      </Group>

      <Paper withBorder p="sm" radius="md">
        <Group justify="space-between" wrap="nowrap" gap="sm">
          <Group gap="sm" wrap="nowrap" style={{ minWidth: 0 }}>
            <Avatar
              src={profile?.profile?.avatarUrl ?? undefined}
              radius="md"
              size={38}
              color="blue"
            >
              <IconUser size={18} />
            </Avatar>
            <Box style={{ minWidth: 0 }}>
              <Text size="sm" fw={600} truncate>
                {displayName}
              </Text>
              <Group gap={6} wrap="wrap">
                {profile?.friendCode && (
                  <Text size="xs" c="dimmed" ff="monospace">
                    {profile.friendCode}
                  </Text>
                )}
                {rating !== null && (
                  <Badge size="xs" variant="light" color="teal">
                    Rating {rating}
                  </Badge>
                )}
              </Group>
            </Box>
          </Group>

          <Button
            size="xs"
            variant="subtle"
            color="gray"
            leftSection={<IconSwitchHorizontal size={14} />}
            onClick={onSwitchAccount}
            disabled={submitting}
          >
            切换账号
          </Button>
        </Group>
      </Paper>

      <Stack gap="xs">
        <Text size="sm" fw={600}>
          该应用将获得以下只读权限：
        </Text>
        <Paper withBorder p="sm" radius="md">
          <Stack gap="xs">
            {clientInfo.scopes.map((item) => (
              <Group key={item.id} gap="xs" align="flex-start" wrap="nowrap">
                <ThemeIcon
                  color="teal"
                  variant="light"
                  size={20}
                  radius="xl"
                  mt={2}
                >
                  <IconCheck size={12} />
                </ThemeIcon>
                <Box style={{ flex: 1 }}>
                  <Text size="sm" fw={500}>
                    {item.label}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {item.description}
                  </Text>
                </Box>
              </Group>
            ))}
          </Stack>
        </Paper>
      </Stack>

      <Group gap={6} wrap="nowrap">
        <IconExternalLink size={14} style={{ flexShrink: 0, opacity: 0.65 }} />
        <Text size="xs" c="dimmed" truncate>
          授权完成后将跳转至：{formatRedirectOrigin(clientInfo.redirectUri)}
        </Text>
      </Group>

      {syncNotice === "syncing" && (
        <Alert
          color="blue"
          variant="light"
          title="正在首次同步你的舞萌成绩"
          icon={<Loader size={16} />}
        >
          <Text size="xs">
            系统正在后台为你拉取 B50 成绩（通常需要 10 到 30
            秒），完成后会自动提示。你也可以直接点击下方「允许授权并返回」，目标应用会自动等待成绩落库。
          </Text>
        </Alert>
      )}

      {syncNotice === "ready" && (
        <Alert
          color="teal"
          variant="light"
          title="成绩已同步就绪"
          icon={<IconCheck size={16} />}
        >
          <Text size="xs">
            你的 B50 成绩已同步完成，点击下方「允许授权并返回」即可直接带入。
          </Text>
        </Alert>
      )}

      {syncNotice === "never_synced" && (
        <Alert
          color="yellow"
          variant="light"
          title="当前账号暂未查到舞萌成绩"
          icon={<IconAlertCircle size={16} />}
        >
          <Stack gap={6}>
            <Text size="xs">
              如果你是新账号，建议先前往主站更新一次成绩再授权；也可以先授权进入应用，稍后再同步最新
              B50。
            </Text>
            <Group gap="xs">
              <Button
                component="a"
                href="/app/sync"
                target="_blank"
                rel="noopener noreferrer"
                size="compact-xs"
                variant="light"
                color="yellow"
                rightSection={<IconExternalLink size={12} />}
              >
                前往更新成绩
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}

      {submitError && (
        <Alert color="red" variant="light" icon={<IconAlertCircle size={16} />}>
          {submitError}
        </Alert>
      )}

      <Divider />

      <Group justify="flex-end" gap="sm">
        <Button variant="default" onClick={onCancel} disabled={submitting}>
          取消
        </Button>
        <Button onClick={onApprove} loading={submitting}>
          允许授权并返回
        </Button>
      </Group>
    </Stack>
  );
}

export default function OAuthAuthorizePage() {
  useDocumentTitle("应用授权 - maimai Score Hub");

  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { token, clearToken, profile, profileLoading, refreshProfile } =
    useAuth();

  const query = useMemo(() => parseOAuthQuery(searchParams), [searchParams]);
  const clientParamError = useMemo(() => validateOAuthQuery(query), [query]);

  const [clientFetchState, setClientFetchState] = useState<{
    key: string;
    info: OAuthClientMetadata | null;
    error: string | null;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<
    "syncing" | "ready" | "never_synced" | null
  >(null);

  const requestKey = `${query.clientId}|${query.redirectUri}|${query.scope}`;

  useEffect(() => {
    if (token && !profile && !profileLoading) {
      void refreshProfile();
    }
  }, [token, profile, profileLoading, refreshProfile]);

  useEffect(() => {
    if (clientParamError) {
      return;
    }

    const controller = new AbortController();
    const qs = new URLSearchParams({ redirect_uri: query.redirectUri });
    if (query.scope) {
      qs.set("scope", query.scope);
    }

    fetch(
      apiUrl(
        `/oauth/clients/${encodeURIComponent(query.clientId)}?${qs.toString()}`,
      ),
      { signal: controller.signal },
    )
      .then(async (res) => {
        const text = await res.text();
        const data = text
          ? (JSON.parse(text) as OAuthClientMetadata & OAuthErrorPayload)
          : null;
        if (!res.ok || !data) {
          throw new Error(
            extractApiError(data, `授权请求校验失败（HTTP ${res.status}）`),
          );
        }
        setClientFetchState({ key: requestKey, info: data, error: null });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setClientFetchState({
          key: requestKey,
          info: null,
          error: formatRequestErrorMessage(err, "授权请求参数无效，无法继续"),
        });
      });

    return () => controller.abort();
  }, [
    query.clientId,
    query.redirectUri,
    query.scope,
    clientParamError,
    requestKey,
  ]);

  const isCurrentResult = clientFetchState?.key === requestKey;
  const loadingClient = !clientParamError && !isCurrentResult;
  const clientInfo = !clientParamError && isCurrentResult ? clientFetchState.info : null;
  const validationError =
    clientParamError ?? (isCurrentResult ? clientFetchState.error : null);

  const requestsScoresScope = Boolean(
    clientInfo?.scopes.some((scope) => scope.id === "scores:read"),
  );

  useEffect(() => {
    if (!token || !requestsScoresScope) {
      setSyncNotice(null);
      return;
    }

    let cancelled = false;
    let pollTimer: number | null = null;
    let sawSyncing = false;
    let attempts = 0;
    const controller = new AbortController();

    const check = async () => {
      try {
        const res = await fetchOAuthSyncStatus(token, controller.signal);
        if (cancelled || !res) {
          return;
        }
        if (res.hasScores) {
          if (sawSyncing) {
            setSyncNotice("ready");
            void refreshProfile();
          } else {
            setSyncNotice(null);
          }
          return;
        }
        if (res.syncStatus === "syncing") {
          sawSyncing = true;
          setSyncNotice("syncing");
          attempts += 1;
          if (attempts < 15) {
            pollTimer = window.setTimeout(() => void check(), 4000);
          }
          return;
        }
        setSyncNotice("never_synced");
      } catch {
        // Ignore abort / transient status probe errors; never block OAuth approval.
      }
    };

    void check();

    return () => {
      cancelled = true;
      controller.abort();
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
      }
    };
  }, [token, requestsScoresScope, refreshProfile]);

  const redirectToLogin = (revoke: boolean) => {
    const returnTo = `${location.pathname}${location.search}`;
    savePostLoginRedirect(returnTo);
    clearToken({ revoke });
    navigate(`/login?redirect=${encodeURIComponent(returnTo)}`, {
      replace: true,
    });
  };

  const handleCancel = () => {
    if (!clientInfo?.redirectUri) {
      navigate("/app/sync", { replace: true });
      return;
    }
    const target = new URL(clientInfo.redirectUri);
    target.searchParams.set("error", "access_denied");
    target.searchParams.set("error_description", "用户取消了授权");
    if (query.state) {
      target.searchParams.set("state", query.state);
    }
    window.location.assign(target.toString());
  };

  const handleApprove = async () => {
    if (!clientInfo || !token) {
      return;
    }
    setSubmitting(true);
    setSubmitError(null);

    try {
      const outcome = await submitOAuthApproval(token, {
        client_id: query.clientId,
        redirect_uri: clientInfo.redirectUri,
        response_type: query.responseType,
        ...(query.scope ? { scope: query.scope } : {}),
        code_challenge: query.codeChallenge,
        code_challenge_method: query.codeChallengeMethod,
        ...(query.state ? { state: query.state } : {}),
      });
      if (outcome.kind === "unauthorized") {
        redirectToLogin(false);
        return;
      }
      if (outcome.kind === "error") {
        setSubmitError(outcome.message);
        setSubmitting(false);
        return;
      }
      window.location.assign(outcome.redirectUrl);
    } catch (err: unknown) {
      setSubmitError(formatRequestErrorMessage(err, "授权失败，请稍后重试"));
      setSubmitting(false);
    }
  };

  return (
    <AppShell header={{ height: 56 }} padding="md">
      <AppShell.Header>
        <AppHeader />
      </AppShell.Header>

      <AppShell.Main
        style={{
          display: "flex",
          flexDirection: "column",
          minHeight: "calc(100dvh - 56px)",
        }}
      >
        <Container size="xs" w="100%" my="auto" py="md">
          <AppCard>
            {loadingClient ? (
              <Center py="xl">
                <Stack align="center" gap="sm">
                  <Loader size="sm" />
                  <Text size="sm" c="dimmed">
                    正在验证授权请求...
                  </Text>
                </Stack>
              </Center>
            ) : validationError || !clientInfo ? (
              <OAuthInvalidView
                message={validationError ?? "无法识别该授权请求"}
                onGoHome={() => navigate("/app/sync")}
              />
            ) : (
              <OAuthConsentView
                clientInfo={clientInfo}
                profile={profile}
                syncNotice={syncNotice}
                submitting={submitting}
                submitError={submitError}
                onSwitchAccount={() => redirectToLogin(true)}
                onCancel={handleCancel}
                onApprove={() => void handleApprove()}
              />
            )}
          </AppCard>
        </Container>

        <IcpFooter />
      </AppShell.Main>
    </AppShell>
  );
}
