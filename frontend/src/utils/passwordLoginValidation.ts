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

export type PasswordSettingsValidationError = {
  color: "yellow" | "red";
  title?: string;
  message: string;
};

const FRIEND_CODE_RE = /^\d{15}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

export function getAccountUsernameError(username: string): string | null {
  const trimmed = username.trim();
  if (!trimmed) {
    return null;
  }
  if (FRIEND_CODE_RE.test(trimmed)) {
    return "用户名不能是 15 位好友码";
  }
  if (trimmed.includes("@")) {
    return "用户名不能包含 @，请输入 3–32 位字母、数字或下划线";
  }
  if (!USERNAME_RE.test(trimmed)) {
    return "用户名需为 3–32 位英文字母、数字或下划线";
  }
  return null;
}

export function getAccountPasswordError(password: string): string | null {
  if (!password) {
    return null;
  }
  if (password.length < 8 || password.length > 72) {
    return "密码长度需为 8–72 位";
  }
  return null;
}

export function validatePasswordSettingsInput(input: {
  accountHasPassword: boolean;
  currentPassword: string;
  newPassword: string;
  passwordChanged: boolean;
  trimmedUsername: string;
  usernameChanged: boolean;
}): PasswordSettingsValidationError | null {
  if (!input.usernameChanged && !input.passwordChanged) {
    return { color: "yellow", message: "没有需要保存的更改" };
  }
  if (input.usernameChanged && !input.trimmedUsername) {
    return {
      color: "red",
      title: "用户名不能为空",
      message: "如需修改用户名，请输入 3–32 位英文字母、数字或下划线。",
    };
  }
  if (input.usernameChanged) {
    const usernameError = getAccountUsernameError(input.trimmedUsername);
    if (usernameError) {
      return {
        color: "red",
        title: "用户名格式不正确",
        message: usernameError,
      };
    }
  }
  if (!input.accountHasPassword && !input.passwordChanged) {
    return {
      color: "red",
      title: "请先设置密码",
      message: "首次设置用户名时也需要同时设置密码。",
    };
  }
  if (input.accountHasPassword && !input.currentPassword) {
    return {
      color: "red",
      title: "请输入当前密码",
      message: "修改用户名或密码需要验证当前密码。",
    };
  }
  if (input.currentPassword.length > 72) {
    return {
      color: "red",
      title: "当前密码格式不正确",
      message: "当前密码长度不能超过 72 位。",
    };
  }
  if (input.passwordChanged) {
    const passwordError = getAccountPasswordError(input.newPassword);
    if (passwordError) {
      return {
        color: "red",
        title: "密码格式不正确",
        message: passwordError,
      };
    }
  }
  return null;
}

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
