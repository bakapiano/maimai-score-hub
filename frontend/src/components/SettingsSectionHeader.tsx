import { Box, Group, Text } from "@mantine/core";
import type { ReactNode } from "react";

export function SettingsSectionHeader({
  icon,
  title,
  color,
}: {
  icon: ReactNode;
  title: string;
  color?: string;
}) {
  return (
    <Group gap="xs" align="center">
      <Box
        style={{
          width: 28,
          height: 28,
          borderRadius: 7,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: color
            ? `var(--mantine-color-${color}-light)`
            : "var(--mantine-color-gray-light)",
          color: color
            ? `var(--mantine-color-${color}-light-color)`
            : "var(--mantine-color-gray-light-color)",
          flexShrink: 0,
        }}
      >
        {icon}
      </Box>
      <Text fw={700} size="md" c={color} style={{ lineHeight: 1.2 }}>
        {title}
      </Text>
    </Group>
  );
}

export function SettingRow({
  title,
  description,
  action,
  keepDescriptionOnMobile = false,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  keepDescriptionOnMobile?: boolean;
}) {
  const hideDescriptionOnMobile = Boolean(action) && !keepDescriptionOnMobile;

  return (
    <Group justify="space-between" align="center" wrap="wrap" gap="sm">
      <Box style={{ flex: "1 1 200px", minWidth: 0 }}>
        <Text size="sm" fw={600}>
          {title}
        </Text>
        {description ? (
          <Text
            size="xs"
            c="dimmed"
            mt={2}
            visibleFrom={hideDescriptionOnMobile ? "sm" : undefined}
          >
            {description}
          </Text>
        ) : null}
      </Box>
      {action ? <Box style={{ flex: "0 0 auto" }}>{action}</Box> : null}
    </Group>
  );
}
