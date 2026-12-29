import { Button, Divider, Group, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { QqBotBindingItem } from "@maimai-score-hub/shared";
import { useEffect, useState } from "react";

import { getQqBotBindings, unbindQqBot } from "../api/qqBot";
import { SettingRow } from "./SettingsSectionHeader";
import dangerClasses from "./SettingsDangerControl.module.css";

type QqBotBindingSectionProps = {
  token: string;
};

function formatBoundDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return iso.slice(0, 10);
  }
}

export function QqBotBindingSection({ token }: QqBotBindingSectionProps) {
  const [bindings, setBindings] = useState<QqBotBindingItem[] | null>(null);
  const [unbindingAppId, setUnbindingAppId] = useState<string | null>(null);
  const [confirmAppId, setConfirmAppId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getQqBotBindings(token)
      .then((res) => {
        if (!cancelled) {
          setBindings(res.bindings);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBindings([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function handleUnbind(botAppId: string) {
    setUnbindingAppId(botAppId);
    try {
      await unbindQqBot(token, botAppId);
      setBindings((prev) =>
        (prev ?? []).filter((item) => item.botAppId !== botAppId),
      );
      setConfirmAppId(null);
      notifications.show({
        title: "已解绑",
        message: "QQ 机器人绑定已解除，原 Bot 凭证已立即失效",
        color: "teal",
      });
    } catch (err) {
      notifications.show({
        title: "解绑失败",
        message: err instanceof Error ? err.message : "请稍后重试",
        color: "red",
      });
    } finally {
      setUnbindingAppId(null);
    }
  }

  if (bindings === null) {
    return null;
  }

  return (
    <>
      <Divider />
      {bindings.length === 0 ? (
        <SettingRow
          title="QQ 机器人"
          description="未绑定 · 在 QQ 添加 MaiScoreHub Bot，私聊发送舞萌二维码或 /bind 即可绑定"
          action={
            <Text size="xs" c="dimmed">
              未绑定
            </Text>
          }
        />
      ) : (
        <Stack gap="xs">
          {bindings.map((binding) => {
            const confirming = confirmAppId === binding.botAppId;
            return (
              <SettingRow
                key={binding.id}
                title="QQ 机器人"
                description={`已绑定（${binding.externalIdMasked} · ${binding.idType === "guild_user" ? "频道" : "私聊/群聊"} · ${formatBoundDate(binding.createdAt)}）`}
                action={
                  confirming ? (
                    <Group gap={6} wrap="nowrap">
                      <Button
                        size="xs"
                        variant="default"
                        className={dangerClasses.neutralButton}
                        onClick={() => setConfirmAppId(null)}
                      >
                        取消
                      </Button>
                      <Button
                        size="xs"
                        color="red"
                        loading={unbindingAppId === binding.botAppId}
                        onClick={() => handleUnbind(binding.botAppId)}
                      >
                        确认解绑
                      </Button>
                    </Group>
                  ) : (
                    <Button
                      size="xs"
                      variant="default"
                      className={dangerClasses.outlineDanger}
                      onClick={() => setConfirmAppId(binding.botAppId)}
                    >
                      解绑
                    </Button>
                  )
                }
              />
            );
          })}
        </Stack>
      )}
    </>
  );
}
