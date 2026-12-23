import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatDxnetErrorMessage,
  formatHttpStatusMessage,
  formatUserFacingError,
} from "../src/utils/errorMessages.ts";

describe("errorMessages", () => {
  it("maps HTTP status codes to concise Chinese messages", () => {
    assert.equal(formatHttpStatusMessage(401), "登录状态已失效，请重新登录");
    assert.equal(formatHttpStatusMessage(403), "没有操作权限");
    assert.equal(formatHttpStatusMessage(404), "请求的资源不存在");
    assert.equal(formatHttpStatusMessage(429), "操作过于频繁，请稍后再试");
    assert.equal(formatHttpStatusMessage(502), "服务暂时不可用，请稍后重试");
    assert.equal(formatHttpStatusMessage(400), "请求失败，请稍后重试");
  });

  it("translates raw Unexpected status and HTTP N errors", () => {
    assert.equal(
      formatUserFacingError("Unexpected status: 503"),
      "服务暂时不可用，请稍后重试",
    );
    assert.equal(
      formatUserFacingError("HTTP 429"),
      "操作过于频繁，请稍后再试",
    );
    assert.equal(
      formatUserFacingError("HTTP 401"),
      "登录状态已失效，请重新登录",
    );
  });

  it("translates SDGB codes and never leaks internal jargon", () => {
    assert.equal(
      formatUserFacingError("QR_EXPIRED"),
      "二维码已过期，请重新获取二维码后重试",
    );
    assert.equal(
      formatUserFacingError("CIRCUIT_BREAKER_OPEN: sdgb tripped"),
      "华立服务暂时异常，请稍后再试",
    );
    assert.equal(
      formatUserFacingError("NO_RESPONDERS"),
      "同步服务暂时繁忙，请稍后重试",
    );
    assert.equal(
      formatUserFacingError("UserLoginApi returnCode=102"),
      "机台登录被拒绝，请确认未在机台游玩并重新获取二维码后重试",
    );
  });

  it("maps DXNet error codes and raw worker English errors", () => {
    assert.equal(
      formatDxnetErrorMessage(
        "cabinet_friend_limit_reached",
        "Cabinet friendship preparation failed",
      ),
      "你的舞萌好友可能已满 100 人，请删除 1 位好友后重试",
    );
    assert.equal(
      formatDxnetErrorMessage(
        "cabinet_friendship_unconfirmed",
        "Cabinet friendship could not be confirmed",
      ),
      "未能确认好友关系，请重试或改用二维码更新",
    );
    assert.equal(
      formatDxnetErrorMessage(
        "cabinet_bot_unavailable",
        "当前没有具备好友容量的 v2 Bot",
      ),
      "同步服务当前繁忙，请稍后重试或改用二维码更新",
    );
    assert.equal(
      formatDxnetErrorMessage(null, "DXNet job deadline exceeded"),
      "同步等待超时，请重新发起更新",
    );
    assert.equal(
      formatDxnetErrorMessage(
        "job_deadline_exceeded",
        "好友请求发送超时，请稍后再试",
      ),
      "好友请求发送超时，请稍后再试",
    );
  });

  it("preserves clean Chinese messages and falls back for unknown English errors", () => {
    assert.equal(
      formatUserFacingError("图片中未识别出二维码"),
      "图片中未识别出二维码",
    );
    assert.equal(
      formatUserFacingError("Internal server error", { status: 500 }),
      "服务暂时不可用，请稍后重试",
    );
    assert.equal(
      formatUserFacingError("Unknown technical failure", {
        fallback: "操作失败，请重试",
      }),
      "操作失败，请重试",
    );
  });
});
