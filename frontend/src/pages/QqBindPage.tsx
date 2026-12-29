import {
  Alert,
  Button,
  Center,
  Container,
  Group,
  Loader,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconCheck,
  IconMessageCircle,
  IconSettings,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import {
  QqBotApiError,
  consumeQqBotBindTicket,
  inspectQqBotBindTicket,
} from "../api/qqBot";
import { AppCard } from "../components/AppCard";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useAuth } from "../providers/AuthContext";

type PageState =
  | { kind: "loading" }
  | { kind: "invalid"; message: string }
  | { kind: "success"; alreadyBound: boolean; externalIdMasked: string }
  | { kind: "conflict_user_other_qq" }
  | {
      kind: "confirm_rebind";
      existingFriendCode: string | null;
      externalIdMasked: string;
    }
  | { kind: "error"; message: string };

export default function QqBindPage() {
  useDocumentTitle("绑定 QQ 机器人");
  const { token, profile } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const ticket = searchParams.get("ticket")?.trim() ?? "";

  const [state, setState] = useState<PageState>({ kind: "loading" });
  const [rebinding, setRebinding] = useState(false);
  const autoAttemptedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!token) {
      return;
    }
    if (!ticket) {
      setState({
        kind: "invalid",
        message: "缺少绑定票据，请在 QQ 中向机器人重新发送 /bind 获取链接。",
      });
      return;
    }
    if (autoAttemptedRef.current === `${token}:${ticket}`) {
      return;
    }
    autoAttemptedRef.current = `${token}:${ticket}`;

    let cancelled = false;
    setState({ kind: "loading" });

    (async () => {
      try {
        const info = await inspectQqBotBindTicket(token, ticket);
        if (cancelled) {return;}

        if (!info.valid) {
          setState({
            kind: "invalid",
            message:
              "绑定链接已过期或已被使用，请在 QQ 中向机器人重新发送 /bind 获取新链接。",
          });
          return;
        }
        if (info.alreadyBoundToCurrentUser) {
          setState({
            kind: "success",
            alreadyBound: true,
            externalIdMasked: info.externalIdMasked,
          });
          return;
        }
        if (info.currentUserAlreadyBoundOtherExternalId) {
          setState({ kind: "conflict_user_other_qq" });
          return;
        }
        if (info.existingBoundToAnotherUser) {
          setState({
            kind: "confirm_rebind",
            existingFriendCode: info.existingFriendCode,
            externalIdMasked: info.externalIdMasked,
          });
          return;
        }

        // Clean new bind: automatically complete binding right after login/register.
        const consumed = await consumeQqBotBindTicket(token, { ticket });
        if (cancelled) {return;}
        setState({
          kind: "success",
          alreadyBound: false,
          externalIdMasked: consumed.binding.externalIdMasked,
        });
      } catch (err) {
        if (cancelled) {return;}
        if (err instanceof QqBotApiError) {
          if (err.code === "USER_ALREADY_BOUND_OTHER_QQ") {
            setState({ kind: "conflict_user_other_qq" });
            return;
          }
          if (err.code === "QQ_ALREADY_BOUND") {
            setState({
              kind: "confirm_rebind",
              existingFriendCode: null,
              externalIdMasked: "",
            });
            return;
          }
          if (err.code === "QQ_BIND_TICKET_EXPIRED") {
            setState({ kind: "invalid", message: err.message });
            return;
          }
          setState({ kind: "error", message: err.message });
          return;
        }
        setState({
          kind: "error",
          message: err instanceof Error ? err.message : "绑定失败，请稍后重试",
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [token, ticket]);

  async function handleConfirmRebind() {
    if (!token || !ticket) {return;}
    setRebinding(true);
    try {
      const res = await consumeQqBotBindTicket(token, {
        ticket,
        forceRebind: true,
      });
      setState({
        kind: "success",
        alreadyBound: false,
        externalIdMasked: res.binding.externalIdMasked,
      });
    } catch (err) {
      setState({
        kind: "error",
        message: err instanceof Error ? err.message : "换绑失败，请稍后重试",
      });
    } finally {
      setRebinding(false);
    }
  }

  return (
    <Container size="xs" py="xl">
      <AppCard>
        <Stack gap="md">
          <Group gap="sm">
            <ThemeIcon size={40} radius="md" variant="light" color="blue">
              <IconMessageCircle size={22} />
            </ThemeIcon>
            <Stack gap={2}>
              <Title order={4}>绑定 QQ 机器人</Title>
              <Text size="xs" c="dimmed">
                当前登录账号：{profile?.friendCode || "-"}
              </Text>
            </Stack>
          </Group>

          {state.kind === "loading" && (
            <Center py="lg">
              <Stack align="center" gap="xs">
                <Loader size="sm" />
                <Text size="sm" c="dimmed">
                  正在自动完成 QQ 机器人绑定...
                </Text>
              </Stack>
            </Center>
          )}

          {state.kind === "success" && (
            <Stack gap="md">
              <Alert
                color="teal"
                icon={<IconCheck size={18} />}
                title={
                  state.alreadyBound ? "已绑定当前账号" : "QQ 机器人绑定成功"
                }
              >
                {state.externalIdMasked
                  ? `已关联 QQ 标识 ${state.externalIdMasked}。`
                  : "已完成绑定。"}
                现在可以切回 QQ 直接发送 <b>/b50</b>、<b>/card</b> 或私聊发送舞萌二维码更新成绩。
              </Alert>
              <Button onClick={() => navigate("/app/sync", { replace: true })}>
                前往成绩同步页
              </Button>
            </Stack>
          )}

          {state.kind === "confirm_rebind" && (
            <Stack gap="md">
              <Alert
                color="orange"
                icon={<IconAlertCircle size={18} />}
                title="该 QQ 已绑定其他 Score Hub 账号"
              >
                当前 QQ{state.externalIdMasked ? `（${state.externalIdMasked}）` : ""}
                已绑定好友码{" "}
                <b>{state.existingFriendCode ?? "其他账号"}</b>。确认换绑后，将解除原绑定并关联到当前账号{" "}
                <b>{profile?.friendCode || "-"}</b>。
              </Alert>
              <Group justify="flex-end" gap="xs">
                <Button
                  variant="default"
                  onClick={() => navigate("/app/sync", { replace: true })}
                >
                  取消
                </Button>
                <Button
                  color="orange"
                  loading={rebinding}
                  onClick={handleConfirmRebind}
                >
                  确认换绑
                </Button>
              </Group>
            </Stack>
          )}

          {state.kind === "conflict_user_other_qq" && (
            <Stack gap="md">
              <Alert
                color="red"
                icon={<IconAlertCircle size={18} />}
                title="当前账号已绑定其他 QQ"
              >
                为了防止误覆盖，请先前往设置页解绑原 QQ 机器人，再重新打开绑定链接。
              </Alert>
              <Button
                leftSection={<IconSettings size={16} />}
                onClick={() => navigate("/app/settings", { replace: true })}
              >
                前往设置页管理绑定
              </Button>
            </Stack>
          )}

          {(state.kind === "invalid" || state.kind === "error") && (
            <Stack gap="md">
              <Alert
                color="red"
                icon={<IconAlertCircle size={18} />}
                title={state.kind === "invalid" ? "链接已失效" : "绑定失败"}
              >
                {state.message}
              </Alert>
              <Button
                variant="default"
                onClick={() => navigate("/app/sync", { replace: true })}
              >
                返回首页
              </Button>
            </Stack>
          )}
        </Stack>
      </AppCard>
    </Container>
  );
}
