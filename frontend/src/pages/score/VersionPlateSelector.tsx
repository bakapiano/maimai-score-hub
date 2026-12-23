import {
  Badge,
  Box,
  Group,
  Modal,
  ScrollArea,
  SimpleGrid,
  Stack,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";

import {
  getVersionLogoUrl,
  getVersionVisualMeta,
  type VersionVisualMeta,
} from "../../constants/plateAssets";
import { PLAN_SHORT_LABELS, type PlatePlan } from "../../constants/platePlan";

export type VersionPlanSummary = {
  plan: PlatePlan;
  completed: number;
  total: number;
};

export type VersionSelectorOption = {
  versionKey: string;
  summaries: VersionPlanSummary[];
};

function VersionEmblem({ meta }: { meta: VersionVisualMeta }) {
  const height = 64;
  const width = 136;

  if (meta.logoId !== null) {
    return (
      <Box
        style={{
          height,
          width,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <img
          src={getVersionLogoUrl(meta.logoId)}
          alt={meta.title}
          style={{
            maxHeight: height,
            maxWidth: width,
            width: "auto",
            height: "auto",
            objectFit: "contain",
            display: "block",
          }}
        />
      </Box>
    );
  }

  return (
    <Box
      style={{
        height,
        width,
        padding: "6px 12px",
        borderRadius: 8,
        background: meta.badgeGradient,
        color: "#ffffff",
        fontSize: 14,
        fontWeight: 800,
        letterSpacing: "-0.01em",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        boxShadow: "0 2px 6px rgba(0, 0, 0, 0.22)",
        lineHeight: 1.2,
      }}
    >
      {meta.legacyLabel ?? meta.title}
    </Box>
  );
}

function PlanProgressInline({
  summaries,
}: {
  summaries: VersionPlanSummary[];
}) {
  return (
    <Group gap={8} wrap="wrap" style={{ rowGap: 2 }}>
      {summaries.map((item) => {
        const earned = item.total > 0 && item.completed >= item.total;
        const pct =
          item.total > 0 ? Math.round((item.completed / item.total) * 100) : 0;
        return (
          <Text
            key={item.plan}
            size="xs"
            fw={earned ? 700 : 500}
            c={earned ? "teal" : "dimmed"}
            style={{ fontVariantNumeric: "tabular-nums" }}
          >
            {PLAN_SHORT_LABELS[item.plan]} {earned ? "100%" : `${pct}%`}
          </Text>
        );
      })}
    </Group>
  );
}

function VersionModalCard({
  opt,
  isSelected,
  onSelect,
}: {
  opt: VersionSelectorOption;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const meta = getVersionVisualMeta(opt.versionKey);

  return (
    <UnstyledButton
      w="100%"
      onClick={onSelect}
      style={{
        height: 92,
        borderRadius: "var(--msh-radius-panel)",
        padding: "10px 14px",
        border: isSelected
          ? "2px solid var(--mantine-color-blue-6)"
          : "1px solid light-dark(var(--mantine-color-gray-3), var(--mantine-color-dark-4))",
        background: isSelected
          ? "light-dark(var(--mantine-color-blue-0), rgba(59, 130, 246, 0.14))"
          : "light-dark(var(--mantine-color-white), var(--mantine-color-dark-6))",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        transition: "border-color 120ms ease, background 120ms ease",
      }}
    >
      <Group gap="sm" wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
        <VersionEmblem meta={meta} />
        <Stack gap={4} style={{ minWidth: 0, flex: 1 }}>
          <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
            <Text size="sm" fw={isSelected ? 800 : 700} truncate>
              {meta.title}
            </Text>
            <Badge
              size="sm"
              variant="light"
              color="gray"
              style={{
                fontSize: 12,
                fontWeight: 600,
                textTransform: "none",
                flexShrink: 0,
              }}
            >
              {meta.eraTag}
            </Badge>
          </Group>
          <PlanProgressInline summaries={opt.summaries} />
        </Stack>
      </Group>
    </UnstyledButton>
  );
}

export function VersionPlateModal({
  opened,
  onClose,
  options,
  value,
  onChange,
}: {
  opened: boolean;
  onClose: () => void;
  options: VersionSelectorOption[];
  value: string | null;
  onChange: (versionKey: string) => void;
}) {
  const isMobile = useMediaQuery("(max-width: 48em)");
  const selected =
    options.find((opt) => opt.versionKey === value) ?? options[0];
  if (!selected) {
    return null;
  }

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={
        <Text fw={700} size="md">
          选择版本
        </Text>
      }
      fullScreen={Boolean(isMobile)}
      size="xl"
      radius={isMobile ? 0 : "lg"}
      centered
      padding="md"
    >
      {isMobile ? (
        <SimpleGrid cols={1} spacing="xs">
          {options.map((opt) => (
            <VersionModalCard
              key={opt.versionKey}
              opt={opt}
              isSelected={opt.versionKey === selected.versionKey}
              onSelect={() => {
                onChange(opt.versionKey);
                onClose();
              }}
            />
          ))}
        </SimpleGrid>
      ) : (
        <ScrollArea.Autosize mah="70vh" type="auto" offsetScrollbars>
          <SimpleGrid cols={2} spacing="xs">
            {options.map((opt) => (
              <VersionModalCard
                key={opt.versionKey}
                opt={opt}
                isSelected={opt.versionKey === selected.versionKey}
                onSelect={() => {
                  onChange(opt.versionKey);
                  onClose();
                }}
              />
            ))}
          </SimpleGrid>
        </ScrollArea.Autosize>
      )}
    </Modal>
  );
}
