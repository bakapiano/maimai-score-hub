import { Anchor, Box, Text } from "@mantine/core";

export function IcpFooter() {
  return (
    <Box component="footer" mt="auto" py="md" px="md">
      <Text size="xs" c="dimmed" ta="center" style={{ overflowWrap: "anywhere" }}>
        <Anchor
          href="https://beian.miit.gov.cn/"
          target="_blank"
          rel="noreferrer"
          size="xs"
          c="dimmed"
          underline="hover"
        >
          黑ICP备2026002273号-1
        </Anchor>
      </Text>
    </Box>
  );
}
