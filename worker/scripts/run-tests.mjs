import { spawnSync } from "node:child_process";

const SUITES = [
  { args: ["--experimental-strip-types", "src/tests/cleanup-friends.test.ts"] },
  {
    args: [
      "--experimental-strip-types",
      "src/tests/request-runtime-priority.test.ts",
    ],
  },
  {
    args: [
      "--experimental-strip-types",
      "--test",
      "src/tests/friend-snapshot-awakening.test.ts",
    ],
  },
  {
    args: [
      "--experimental-strip-types",
      "--test",
      "src/tests/friend-lifecycle-and-priority.test.ts",
    ],
  },
  {
    args: [
      "--experimental-strip-types",
      "--test",
      "src/tests/dxnet-request-reduction.test.ts",
    ],
  },
  {
    args: [
      "--experimental-strip-types",
      "--test",
      "src/tests/job-preflight.test.ts",
    ],
  },
  {
    args: [
      "--experimental-strip-types",
      "--test",
      "src/tests/cold-start-throttle.test.ts",
    ],
  },
];

for (const suite of SUITES) {
  const result = spawnSync(process.execPath, suite.args, {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
