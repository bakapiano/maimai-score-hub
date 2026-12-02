import { Select, SimpleGrid, Stack, Switch, Text } from "@mantine/core";

import type { ScoreHistorySettings } from "./scoreHistoryTime";

const DAY_START_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour),
  label: `${String(hour).padStart(2, "0")}:00${hour === 6 ? "（默认）" : ""}`,
}));

type ScoreHistoryFilterPanelProps = {
  settings: ScoreHistorySettings;
  onSettingsChange: (patch: Partial<ScoreHistorySettings>) => void;
};

export function ScoreHistoryFilterPanel({
  settings,
  onSettingsChange,
}: ScoreHistoryFilterPanelProps) {
  return (
    <Stack gap="sm">
      <Text size="xs" fw={600} c="dimmed">
        显示设置
      </Text>
      <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm" verticalSpacing="sm">
        <Stack gap={4}>
          <Text size="xs" fw={500}>
            日期分界时间
          </Text>
          <Select
            size="xs"
            data={DAY_START_OPTIONS}
            value={String(settings.dayStartHour)}
            onChange={(value) => {
              if (value !== null) {
                onSettingsChange({ dayStartHour: Number(value) });
              }
            }}
            allowDeselect={false}
            comboboxProps={{ withinPortal: false }}
          />
        </Stack>

        <Switch
          label="合并当日推分"
          description="同一谱面当天多次提升时合并展示"
          checked={settings.mergeSameChart}
          onChange={(event) =>
            onSettingsChange({
              mergeSameChart: event.currentTarget.checked,
            })
          }
          mt={{ base: 0, sm: 18 }}
        />

        <Switch
          label="仅显示关键变化"
          description="达成率评级、FC/FS 状态或 DX 星级提升"
          checked={settings.keyChangesOnly}
          onChange={(event) =>
            onSettingsChange({
              keyChangesOnly: event.currentTarget.checked,
            })
          }
          mt={{ base: 0, sm: 18 }}
        />
      </SimpleGrid>
    </Stack>
  );
}
