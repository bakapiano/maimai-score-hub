import assert from "node:assert/strict";
import test from "node:test";

import {
  getAccountPasswordError,
  getAccountUsernameError,
  validatePasswordLoginInput,
  validatePasswordSettingsInput,
} from "../src/utils/passwordLoginValidation.ts";

test("accepts valid username or 15-digit friendCode with 8-72 char password", () => {
  assert.deepEqual(
    validatePasswordLoginInput({
      identifierType: "username",
      friendCode: "",
      username: "player_01",
      password: "password123",
    }),
    { ok: true },
  );

  assert.deepEqual(
    validatePasswordLoginInput({
      identifierType: "friendCode",
      friendCode: "123456789012345",
      username: "",
      password: "password123",
    }),
    { ok: true },
  );
});

test("flags 15-digit friendCode entered in username mode and suggests switching", () => {
  const result = validatePasswordLoginInput({
    identifierType: "username",
    friendCode: "",
    username: "123456789012345",
    password: "password123",
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "username_is_friend_code");
    assert.equal(result.suggestFriendCodeIdentifier, true);
  }
});

test("flags email and non-ASCII/short usernames with clear Chinese hints", () => {
  const emailResult = validatePasswordLoginInput({
    identifierType: "username",
    friendCode: "",
    username: "user@example.com",
    password: "password123",
  });
  assert.equal(emailResult.ok, false);
  if (!emailResult.ok) {
    assert.equal(emailResult.code, "username_is_email");
  }

  const cnResult = validatePasswordLoginInput({
    identifierType: "username",
    friendCode: "",
    username: "舞萌玩家",
    password: "password123",
  });
  assert.equal(cnResult.ok, false);
  if (!cnResult.ok) {
    assert.equal(cnResult.code, "invalid_username_format");
  }
});

test("flags passwords shorter than 8 characters before hitting backend 400", () => {
  const result = validatePasswordLoginInput({
    identifierType: "username",
    friendCode: "",
    username: "player_01",
    password: "123456",
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "invalid_password_length");
  }
});

test("validates account password settings username and password format before PUT /me/password", () => {
  assert.equal(getAccountUsernameError("player_01"), null);
  assert.notEqual(getAccountUsernameError("ab"), null);
  assert.notEqual(getAccountUsernameError("123456789012345"), null);
  assert.notEqual(getAccountUsernameError("user@example.com"), null);
  assert.notEqual(getAccountUsernameError("舞萌玩家"), null);

  assert.equal(getAccountPasswordError("12345678"), null);
  assert.notEqual(getAccountPasswordError("1234567"), null);
  assert.notEqual(getAccountPasswordError("a".repeat(73)), null);

  const shortPwd = validatePasswordSettingsInput({
    accountHasPassword: false,
    currentPassword: "",
    newPassword: "short",
    passwordChanged: true,
    trimmedUsername: "player_01",
    usernameChanged: true,
  });
  assert.equal(shortPwd?.color, "red");
  assert.equal(shortPwd?.title, "密码格式不正确");

  const badUser = validatePasswordSettingsInput({
    accountHasPassword: true,
    currentPassword: "oldpassword123",
    newPassword: "",
    passwordChanged: false,
    trimmedUsername: "舞萌玩家",
    usernameChanged: true,
  });
  assert.equal(badUser?.color, "red");
  assert.equal(badUser?.title, "用户名格式不正确");

  const validFirstSet = validatePasswordSettingsInput({
    accountHasPassword: false,
    currentPassword: "",
    newPassword: "password123",
    passwordChanged: true,
    trimmedUsername: "player_01",
    usernameChanged: true,
  });
  assert.equal(validFirstSet, null);
});
