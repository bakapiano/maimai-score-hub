import { Button, Center, Stack, Text } from "@mantine/core";
import { Component, type ErrorInfo, type ReactNode } from "react";

import { recordReactError } from "../utils/observability";

type ErrorBoundaryProps = {
  children: ReactNode;
  resetKey?: string;
};

type ErrorBoundaryState = {
  hasError: boolean;
};

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
  };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    recordReactError(error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <Center mih="60dvh" p="md">
        <Stack align="center" gap="sm" maw={360}>
          <Text fw={600} ta="center">
            页面渲染发生异常
          </Text>
          <Text size="sm" c="dimmed" ta="center">
            错误已自动上报，请尝试重新加载页面恢复。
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
