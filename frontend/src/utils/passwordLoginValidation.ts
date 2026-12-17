export type PasswordLoginIdentifier = "friendCode" | "username";

export type PasswordLoginValidationCode =
  | "invalid_friend_code"
  | "missing_username"
  | "username_is_friend_code"
  | "username_is_email"
  | "invalid_username_format"
  | "invalid_password_length";

export type PasswordLoginValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: PasswordLoginValidationCode;
      message: string;
      suggestFriendCodeIdentifier?: boolean;
    };

const FRIEND_CODE_RE = /^\d{15}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

export function validatePasswordLoginInput(input: {
  identifierType: PasswordLoginIdentifier;
  friendCode: string;
  username: string;
  password: string;
}): PasswordLoginValidationResult {
  if (input.identifierType === "friendCode") {
    if (!FRIEND_CODE_RE.test(input.friendCode.trim())) {
      return {
        ok: false,
        code: "invalid_friend_code",
        message: "请输入 15 位数字好友码",
      };
    }
  } else {
    const trimmed = input.username.trim();
    if (!trimmed) {
      return {
        ok: false,
        code: "missing_username",
        message: "请输入用户名",
      };
    }
    if (FRIEND_CODE_RE.test(trimmed)) {
      return {
        ok: false,
        code: "username_is_friend_code",
        message: "这是 15 位好友码，请改用好友码登录",
        suggestFriendCodeIdentifier: true,
      };
    }
    if (trimmed.includes("@")) {
      return {
        ok: false,
        code: "username_is_email",
        message: "不支持邮箱登录，请输入用户名",
      };
    }
    if (!USERNAME_RE.test(trimmed)) {
      return {
        ok: false,
        code: "invalid_username_format",
        message: "用户名需为 3–32 位字母、数字或下划线",
      };
    }
  }

  if (input.password.length < 8 || input.password.length > 72) {
    return {
      ok: false,
      code: "invalid_password_length",
      message: "密码长度需为 8–72 位",
    };
  }

  return { ok: true };
}
