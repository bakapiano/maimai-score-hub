import { Button, Center, Stack, Text } from "@mantine/core";
import { Component, type ErrorInfo, type ReactNode } from "react";

import {
  isChunkLoadError,
  recordChunkLoadError,
  recordReactError,
} from "../utils/observability";

type Props = {
  children: ReactNode;
  resetKey?: string;
};

type State = {
  hasError: boolean;
  isOffline: boolean;
};

export class ChunkErrorBoundary extends Component<Props, State> {
  state: State = {
    hasError: false,
    isOffline: false,
  };

  static getDerivedStateFromError(): State {
    const offlineNow =
      typeof navigator !== "undefined" && navigator.onLine === false;
    return {
      hasError: true,
      isOffline: offlineNow,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const offlineNow =
      typeof navigator !== "undefined" && navigator.onLine === false;
    if (offlineNow) {
      return;
    }
    if (isChunkLoadError(error)) {
      recordChunkLoadError(error, {
        boundary: "chunk_error_boundary",
      });
      return;
    }
    recordReactError(error, info.componentStack, {
      boundary: "chunk_error_boundary",
    });
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, isOffline: false });
    }
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <Center mih="40dvh" p="md">
        <Stack align="center" gap="sm" maw={360}>
          <Text fw={600} ta="center">
            {this.state.isOffline
              ? "当前处于离线状态，该页面模块尚未缓存"
              : "页面模块加载失败"}
          </Text>
          <Text size="sm" c="dimmed" ta="center">
            {this.state.isOffline
              ? "恢复网络连接后刷新即可加载；已缓存的首页与成绩页面仍可正常访问。"
              : "可能是版本更新或网络波动导致，请尝试重新加载。"}
          </Text>
          <Button
            size="sm"
            variant="outline"
            onClick={() => window.location.reload()}
          >
            重新加载
          </Button>
        </Stack>
      </Center>
    );
  }
}
