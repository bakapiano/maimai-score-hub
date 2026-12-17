import { Box, Group, Paper, Text } from "@mantine/core";
import type { ReactNode } from "react";

export function LoginOptionCard({
  active,
  disabled,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  disabled: boolean;
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <Paper
      component="button"
      type="button"
      aria-pressed={active}
      withBorder
      p="sm"
      disabled={disabled}
      onClick={onClick}
      style={{
        width: "100%",
        textAlign: "left",
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.6 : 1,
        borderColor: active
          ? "var(--mantine-color-blue-6)"
          : "var(--mantine-color-default-border)",
        background: active
          ? "var(--mantine-color-blue-light)"
          : "var(--mantine-color-body)",
      }}
    >
      <Group gap="sm" wrap="nowrap">
        <Box
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            background: active
              ? "var(--mantine-color-blue-filled)"
              : "var(--mantine-color-gray-light)",
            color: active ? "white" : "var(--mantine-color-dimmed)",
          }}
        >
          {icon}
        </Box>
        <Text size="sm" fw={700}>
          {label}
        </Text>
      </Group>
    </Paper>
  );
}
