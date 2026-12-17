import {
  Box,
  Button,
  Collapse,
  Group,
  Image,
  Modal,
  Stack,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import {
  IconBook,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
} from "@tabler/icons-react";
import { Fragment, useMemo, useState } from "react";

import { cdnUrl } from "../api/cdnUrl";

interface TutorialStep {
  shortLabel: string;
  caption: string;
  image: string;
}

function buildQrSteps(isRegister: boolean): TutorialStep[] {
  const action = isRegister ? "注册" : "登录";
  return [
    {
      shortLabel: "获取二维码",
      caption:
        "微信打开「舞萌｜中二」公众号，点底部「玩家二维码」并点开登入二维码卡片",
      image: "/guides/qr-step1-open-card.webp",
    },
    {
      shortLabel: "长按图片",
      caption: "长按页面中间的个人二维码",
      image: "/guides/qr-step2-longpress.webp",
    },
    {
      shortLabel: "保存或识别",
      caption: `选「保存图片」点击下方上传，或选「识别图中二维码」复制内容粘贴，即可完成${action}`,
      image: "/guides/qr-step3-actions.webp",
    },
  ];
}

function buildFriendCodeSteps(
  method: "bot_sends_request" | "user_sends_request",
  isRegister: boolean,
): TutorialStep[] {
  const action = isRegister ? "注册" : "登录";
  const baseSteps: TutorialStep[] = [
    {
      shortLabel: "进入 DX NET",
      caption:
        "微信打开「舞萌｜中二」公众号，点左下角「我的记录」→「舞萌DX」进入 maimai NET",
      image: "/guides/fc-step1-enter.webp",
    },
    {
      shortLabel: "复制好友码",
      caption:
        "点「好友&社团」→ 右下角「你的好友号码」，复制 15 位好友码填到上方并提交",
      image: "/guides/fc-step2-code.webp",
    },
  ];

  if (method === "bot_sends_request") {
    return [
      ...baseSteps,
      {
        shortLabel: "同意申请",
        caption: `在 maimai NET「欢迎添加好友」中点击「同意」接受 Bot 申请，即可自动完成${action}`,
        image: "/guides/fc-step3-accept.webp",
      },
    ];
  }

  return [
    ...baseSteps,
    {
      shortLabel: "搜索 Bot",
      caption:
        "在 maimai NET 点「搜索好友」，输入系统分配的 Bot 好友码并点击「搜索」",
      image: "/guides/fc-step3-search.webp",
    },
    {
      shortLabel: "申请好友",
      caption: `点击右下角「申请好友」向 Bot 发送申请，即可自动完成${action}`,
      image: "/guides/fc-step4-send.webp",
    },
  ];
}

function StepIndicator({
  steps,
  activeIndex,
  onSelect,
}: {
  steps: TutorialStep[];
  activeIndex: number;
  onSelect: (index: number) => void;
}) {
  return (
    <Group gap={6} align="center" wrap="nowrap" px={4} py={2}>
      {steps.map((step, index) => {
        const active = index === activeIndex;
        const completed = index < activeIndex;
        return (
          <Fragment key={step.shortLabel}>
            <UnstyledButton
              type="button"
              onClick={() => onSelect(index)}
              aria-label={`步骤 ${index + 1}：${step.shortLabel}`}
              aria-current={active ? "step" : undefined}
              style={{
                width: 26,
                height: 26,
                borderRadius: "50%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                fontSize: 12,
                fontWeight: 700,
                backgroundColor: active
                  ? "var(--mantine-color-blue-filled)"
                  : completed
                    ? "var(--mantine-color-blue-light)"
                    : "var(--mantine-color-body)",
                color: active
                  ? "var(--mantine-color-white)"
                  : completed
                    ? "var(--mantine-color-blue-light-color)"
                    : "var(--mantine-color-dimmed)",
                border: active
                  ? "1px solid var(--mantine-color-blue-filled)"
                  : completed
                    ? "1px solid var(--mantine-color-blue-light-color)"
                    : "1px solid var(--mantine-color-default-border)",
                transition:
                  "background-color 150ms ease, border-color 150ms ease",
              }}
            >
              {index + 1}
            </UnstyledButton>
            {index < steps.length - 1 && (
              <Box
                style={{
                  flex: 1,
                  height: 2,
                  borderRadius: 1,
                  backgroundColor: completed
                    ? "var(--mantine-color-blue-filled)"
                    : "var(--mantine-color-default-border)",
                  transition: "background-color 150ms ease",
                }}
              />
            )}
          </Fragment>
        );
      })}
    </Group>
  );
}

function TutorialContent({
  steps,
  stepIndex,
  fullScreen,
  onStepChange,
  onClose,
}: {
  steps: TutorialStep[];
  stepIndex: number;
  fullScreen: boolean;
  onStepChange: (index: number) => void;
  onClose: () => void;
}) {
  const safeIndex = Math.min(stepIndex, steps.length - 1);
  const current = steps[safeIndex];
  const isLast = safeIndex === steps.length - 1;

  return (
    <Stack
      gap="sm"
      style={fullScreen ? { height: "100%", flex: 1 } : undefined}
    >
      <StepIndicator
        steps={steps}
        activeIndex={safeIndex}
        onSelect={onStepChange}
      />

      <Text size={fullScreen ? "sm" : "xs"} lh={1.55}>
        <Text span fw={600}>
          步骤 {safeIndex + 1}：
        </Text>
        {current.caption}
      </Text>

      <Box
        p={6}
        style={{
          backgroundColor: "var(--mantine-color-body)",
          border: "1px solid var(--mantine-color-default-border)",
          borderRadius: "var(--mantine-radius-sm)",
          flex: fullScreen ? 1 : undefined,
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Image
          src={cdnUrl(current.image)}
          alt={`步骤 ${safeIndex + 1}：${current.shortLabel}`}
          fit="contain"
          mah={fullScreen ? "calc(100dvh - 230px)" : 440}
          w="100%"
          radius="xs"
        />
      </Box>

      <Group justify="space-between" align="center" pt={fullScreen ? 4 : 0}>
        <Button
          size={fullScreen ? "sm" : "xs"}
          variant="subtle"
          color="gray"
          leftSection={<IconChevronLeft size={15} />}
          disabled={safeIndex === 0}
          onClick={() => onStepChange(Math.max(0, safeIndex - 1))}
        >
          上一步
        </Button>
        <Text size="xs" c="dimmed" fw={500}>
          {safeIndex + 1} / {steps.length}
        </Text>
        {isLast ? (
          <Button
            size={fullScreen ? "sm" : "xs"}
            variant="light"
            color="teal"
            onClick={onClose}
          >
            知道了
          </Button>
        ) : (
          <Button
            size={fullScreen ? "sm" : "xs"}
            variant="light"
            rightSection={<IconChevronRight size={15} />}
            onClick={() =>
              onStepChange(Math.min(steps.length - 1, safeIndex + 1))
            }
          >
            下一步
          </Button>
        )}
      </Group>
    </Stack>
  );
}

export function LoginTutorial({
  kind,
  friendCodeMethod = "bot_sends_request",
  isRegister = false,
}: {
  kind: "friendCode" | "qr";
  friendCodeMethod?: "bot_sends_request" | "user_sends_request";
  isRegister?: boolean;
}) {
  const isMobile = useMediaQuery("(max-width: 48em)") ?? false;
  const [opened, setOpened] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);

  const steps = useMemo(
    () =>
      kind === "qr"
        ? buildQrSteps(isRegister)
        : buildFriendCodeSteps(friendCodeMethod, isRegister),
    [kind, friendCodeMethod, isRegister],
  );

  const title =
    kind === "qr"
      ? isRegister
        ? "二维码注册教程"
        : "二维码使用教程"
      : isRegister
        ? "好友码注册教程"
        : "好友码使用教程";

  return (
    <>
      <Stack gap={6}>
        <UnstyledButton
          type="button"
          onClick={() => setOpened((v) => !v)}
          aria-expanded={!isMobile ? opened : undefined}
          py={2}
          style={{
            alignSelf: "flex-start",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <IconBook
            size={16}
            style={{
              color: "var(--mantine-color-blue-filled)",
              flexShrink: 0,
            }}
          />
          <Text span size="sm" fw={500}>
            {title}
          </Text>
          <Box
            component="span"
            style={{
              display: "inline-flex",
              color: "var(--mantine-color-dimmed)",
            }}
          >
            {isMobile ? (
              <IconChevronRight size={15} />
            ) : opened ? (
              <IconChevronUp size={16} />
            ) : (
              <IconChevronDown size={16} />
            )}
          </Box>
        </UnstyledButton>

        {!isMobile && (
          <Collapse in={opened}>
            <Box pt={4}>
              <TutorialContent
                steps={steps}
                stepIndex={stepIndex}
                fullScreen={false}
                onStepChange={setStepIndex}
                onClose={() => setOpened(false)}
              />
            </Box>
          </Collapse>
        )}
      </Stack>

      <Modal
        opened={isMobile && opened}
        onClose={() => setOpened(false)}
        fullScreen
        title={
          <Group gap={8} wrap="nowrap">
            <IconBook
              size={18}
              style={{ color: "var(--mantine-color-blue-light-color)" }}
            />
            <Text fw={600} size="md">
              {title}
            </Text>
          </Group>
        }
        styles={{
          content: {
            display: "flex",
            flexDirection: "column",
          },
          body: {
            flex: 1,
            display: "flex",
            flexDirection: "column",
            paddingBottom: "calc(var(--mantine-spacing-md) + env(safe-area-inset-bottom, 0px))",
          },
        }}
      >
        <TutorialContent
          steps={steps}
          stepIndex={stepIndex}
          fullScreen
          onStepChange={setStepIndex}
          onClose={() => setOpened(false)}
        />
      </Modal>
    </>
  );
}
