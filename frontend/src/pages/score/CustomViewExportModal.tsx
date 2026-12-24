import {
  Button,
  Group,
  Modal,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { CUSTOM_VIEW_EXPORT_MAX_ITEMS } from "@maimai-score-hub/shared";

export type CustomViewExportModalProps = {
  opened: boolean;
  onClose: () => void;
  defaultTitle: string;
  filterSummary: string;
  totalMatched: number;
  exporting: boolean;
  onExport: (options: {
    viewTitle: string;
    maxItems: number;
    format: "jpeg" | "png";
  }) => Promise<void>;
};

export function CustomViewExportModal({
  opened,
  onClose,
  defaultTitle,
  filterSummary,
  totalMatched,
  exporting,
  onExport,
}: CustomViewExportModalProps) {
  const [title, setTitle] = useState(defaultTitle);
  const [cap, setCap] = useState<"50" | "100">("50");
  const [format, setFormat] = useState<"jpeg" | "png">("jpeg");

  useEffect(() => {
    if (opened) {
      setTitle(defaultTitle || "自定义成绩视图");
    }
  }, [opened, defaultTitle]);

  const maxItems = Math.min(Number(cap), CUSTOM_VIEW_EXPORT_MAX_ITEMS);
  const exportCount = Math.min(totalMatched, maxItems);

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="导出自定义视图图片"
      centered
      size="sm"
      radius="md"
    >
      <Stack gap="sm">
        <TextInput
          label="图片标题"
          maxLength={40}
          value={title}
          onChange={(e) => setTitle(e.currentTarget.value)}
        />

        <Stack gap={4}>
          <Text size="xs" fw={600}>
            最多导出谱面数（按当前排序裁剪）
          </Text>
          <SegmentedControl
            size="xs"
            value={cap}
            onChange={(v) => setCap(v as "50" | "100")}
            data={[
              { value: "50", label: "前 50 张 (推荐 · B50 高度)" },
              { value: "100", label: "前 100 张 (上限)" },
            ]}
          />
        </Stack>

        <Stack gap={4}>
          <Text size="xs" fw={600}>
            图片格式
          </Text>
          <SegmentedControl
            size="xs"
            value={format}
            onChange={(v) => setFormat(v as "jpeg" | "png")}
            data={[
              { value: "jpeg", label: "JPG (体积小 · 推荐)" },
              { value: "png", label: "PNG (无损)" },
            ]}
          />
        </Stack>

        <Text size="xs" c="dimmed">
          将按当前排序导出{" "}
          <Text span fw={700} c="var(--mantine-color-text)">
            {exportCount}
          </Text>{" "}
          张谱面
          {totalMatched > exportCount ? `（共命中 ${totalMatched} 张，已裁剪）` : ""}
          {filterSummary ? ` · ${filterSummary}` : ""}
        </Text>

        <Group justify="flex-end" gap="xs" mt="xs">
          <Button variant="default" size="xs" onClick={onClose} disabled={exporting}>
            取消
          </Button>
          <Button
            size="xs"
            leftSection={<IconDownload size={14} />}
            loading={exporting}
            disabled={exportCount <= 0 || !title.trim()}
            onClick={() =>
              void onExport({
                viewTitle: title.trim(),
                maxItems,
                format,
              })
            }
          >
            导出图片
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
