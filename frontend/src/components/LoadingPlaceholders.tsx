import { Group, Paper, Skeleton, Stack, Table } from "@mantine/core";
import { COVER_TILE_RADIUS } from "../theme";

export function ScoreGridSkeleton({
  sections = 2,
  tilesPerSection = 10,
  tileSize = 72,
}: {
  sections?: number;
  tilesPerSection?: number;
  tileSize?: number;
}) {
  return (
    <Stack gap="lg" aria-label="加载中" aria-busy="true">
      <Paper withBorder radius="md" p="sm">
        <Group justify="space-between" gap="sm" wrap="wrap">
          <Group gap="xs">
            <Skeleton height={22} width={68} radius="xl" />
            <Skeleton height={22} width={68} radius="xl" />
            <Skeleton height={22} width={68} radius="xl" />
          </Group>
          <Skeleton height={22} width={88} radius="sm" />
        </Group>
      </Paper>
      {Array.from({ length: sections }, (_, sectionIdx) => (
        <Stack key={sectionIdx} gap="xs">
          <Group justify="space-between" align="center">
            <Skeleton height={20} width={56} radius="sm" />
            <Group gap={6}>
              <Skeleton height={18} width={52} radius="xl" />
              <Skeleton height={18} width={52} radius="xl" />
            </Group>
          </Group>
          <Group gap="sm" wrap="wrap">
            {Array.from({ length: tilesPerSection }, (_, tileIdx) => (
              <Skeleton
                key={tileIdx}
                width={tileSize}
                height={tileSize}
                radius={COVER_TILE_RADIUS}
              />
            ))}
          </Group>
        </Stack>
      ))}
    </Stack>
  );
}

export function HistoryCardListSkeleton({
  count = 3,
  compact = false,
}: {
  count?: number;
  compact?: boolean;
}) {
  return (
    <Stack gap="xs" aria-label="加载中" aria-busy="true">
      {Array.from({ length: count }, (_, idx) => (
        <Paper key={idx} withBorder radius="md" p={compact ? "xs" : "sm"}>
          <Group gap="sm" wrap="nowrap" align="center">
            {!compact ? (
              <Skeleton width={48} height={48} radius="sm" style={{ flexShrink: 0 }} />
            ) : null}
            <Stack gap={6} style={{ flex: 1, minWidth: 0 }}>
              <Group justify="space-between" gap="xs">
                <Skeleton height={14} width="45%" radius="sm" />
                <Skeleton height={14} width={64} radius="xl" />
              </Group>
              <Skeleton height={12} width="72%" radius="sm" />
            </Stack>
          </Group>
        </Paper>
      ))}
    </Stack>
  );
}

export function SettingsListSkeleton({
  count = 2,
  variant = "default",
}: {
  count?: number;
  variant?: "default" | "passkey" | "session";
}) {
  return (
    <Stack gap="xs" aria-label="加载中" aria-busy="true">
      {Array.from({ length: count }, (_, idx) => {
        if (variant === "passkey") {
          return (
            <Paper key={idx} withBorder radius="md" p="xs">
              <Group justify="space-between" align="flex-start" wrap="nowrap">
                <Stack gap={6} style={{ flex: 1, minWidth: 0 }}>
                  <Group gap="xs">
                    <Skeleton height={16} width="34%" radius="sm" />
                    <Skeleton height={16} width={44} radius="xl" />
                  </Group>
                  <Skeleton height={12} width="58%" radius="sm" />
                  <Skeleton height={12} width="50%" radius="sm" />
                </Stack>
                <Group gap={4} wrap="nowrap">
                  <Skeleton width={28} height={28} radius="sm" />
                  <Skeleton width={28} height={28} radius="sm" />
                </Group>
              </Group>
            </Paper>
          );
        }

        if (variant === "session") {
          return (
            <Paper key={idx} withBorder radius="md" p="xs">
              <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
                <Group gap="xs" wrap="nowrap" style={{ flex: 1, minWidth: 0 }}>
                  <Skeleton
                    width={30}
                    height={30}
                    radius={8}
                    style={{ flexShrink: 0 }}
                  />
                  <Stack gap={6} style={{ flex: 1, minWidth: 0 }}>
                    <Group gap={6}>
                      <Skeleton height={16} width="36%" radius="sm" />
                      {idx === 0 && (
                        <Skeleton height={16} width={52} radius="xl" />
                      )}
                    </Group>
                    <Skeleton height={12} width="64%" radius="sm" />
                  </Stack>
                </Group>
                {idx > 0 && <Skeleton height={22} width={40} radius="sm" />}
              </Group>
            </Paper>
          );
        }

        return (
          <Paper key={idx} withBorder radius="md" p="xs">
            <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
              <Stack gap={6} style={{ flex: 1, minWidth: 0 }}>
                <Skeleton height={14} width="38%" radius="sm" />
                <Skeleton height={11} width="62%" radius="sm" />
              </Stack>
              <Skeleton height={24} width={44} radius="sm" />
            </Group>
          </Paper>
        );
      })}
    </Stack>
  );
}

export function TableRowsSkeleton({
  rows = 6,
  colSpan,
}: {
  rows?: number;
  colSpan: number;
}) {
  return (
    <>
      {Array.from({ length: rows }, (_, idx) => (
        <Table.Tr key={idx}>
          <Table.Td colSpan={colSpan} py="xs">
            <Group gap="sm" wrap="nowrap">
              <Skeleton width={40} height={40} radius="sm" style={{ flexShrink: 0 }} />
              <Stack gap={6} style={{ flex: 1 }}>
                <Skeleton height={13} width="42%" radius="sm" />
                <Skeleton height={10} width="26%" radius="sm" />
              </Stack>
              <Skeleton height={16} width={68} radius="sm" />
            </Group>
          </Table.Td>
        </Table.Tr>
      ))}
    </>
  );
}
