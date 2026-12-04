import { Button } from "@mantine/core";
import { useState } from "react";

import { useAuth } from "../providers/AuthContext";
import { SettingRow } from "./SettingsSectionHeader";
import { StatsCardShareModal } from "./StatsCardShareModal";
import controlClasses from "./SettingsDangerControl.module.css";

export function StatsCardSettingsSection() {
  const { token, offline } = useAuth();
  const [opened, setOpened] = useState(false);

  return (
    <>
      <SettingRow
        title="舞萌名片外链"
        description={
          offline
            ? "离线模式下无法管理分享，请先登录"
            : "生成可嵌入 GitHub README 或个人主页的动态名片链接，随时可重置或关闭"
        }
        action={
          <Button
            size="xs"
            variant="default"
            className={controlClasses.neutralButton}
            disabled={!token || offline}
            onClick={() => setOpened(true)}
            aria-label="舞萌名片外链"
          >
            管理外链
          </Button>
        }
      />
      {token && !offline && (
        <StatsCardShareModal
          opened={opened}
          onClose={() => setOpened(false)}
          token={token}
        />
      )}
    </>
  );
}
