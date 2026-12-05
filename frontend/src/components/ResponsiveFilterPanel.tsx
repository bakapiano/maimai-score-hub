import { Button, Modal } from "@mantine/core";
import { IconFilter } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import { AppCard } from "./AppCard";

type FilterCardProps = {
  children: ReactNode;
};

type MobileFilterModalButtonProps = {
  children: ReactNode;
  active?: boolean;
  title?: string;
  label?: string;
  icon?: ReactNode;
};

export function DesktopFilterCard({ children }: FilterCardProps) {
  return <AppCard visibleFrom="sm">{children}</AppCard>;
}

export function MobileFilterModalButton({
  children,
  title = "筛选",
  label = "筛选",
  icon,
}: MobileFilterModalButtonProps) {
  const [opened, setOpened] = useState(false);

  return (
    <>
      <Button
        hiddenFrom="sm"
        variant="outline"
        size="xs"
        leftSection={icon ?? <IconFilter size={16} />}
        onClick={() => setOpened(true)}
      >
        {label}
      </Button>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title={title}
        fullScreen
        classNames={{
          inner: "msh-safe-modal-inner",
          content: "msh-safe-modal-content",
        }}
        transitionProps={{
          transition: "fade",
          duration: 150,
          timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      >
        {children}
      </Modal>
    </>
  );
}
