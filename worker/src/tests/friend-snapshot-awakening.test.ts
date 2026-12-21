import assert from "node:assert/strict";
import test from "node:test";
import { ReportBotStatusBodySchema } from "@maimai-score-hub/shared";

import { toBotStatusFriend } from "../common/bots/background-tasks/status-report.ts";
import { parseFriendList } from "../common/maimai/parsers/friend-list-parser.ts";

test("parseFriendList extracts awakeningCount and toBotStatusFriend preserves it for backend reporting", () => {
  const html = `<body>
    <div class="see_through_block m_15 m_t_5 p_10 t_l f_0 p_r">
      <div class="name_block f_l f_16">ｍａｉｍａｉ</div>
      <div class="rating_block">16322</div>
      <img src="https://maimai.wahlap.com/maimai-mobile/img/icon_star.png" class="h_30 m_3 v_m" />
      <span class="p_l_10 f_l f_14">×893</span>
      <input type="hidden" name="idx" value="123456789012345" />
    </div>
    <div class="see_through_block m_15 m_t_5 p_10 t_l f_0 p_r">
      <div class="name_block f_l f_16">NEWBIE</div>
      <div class="rating_block">0</div>
      <img src="https://maimai.wahlap.com/maimai-mobile/img/icon_star.png" class="h_30 m_3 v_m" />
      <span class="p_l_10 f_l f_14">×0</span>
      <input type="hidden" name="idx" value="234567890123456" />
    </div>
    <div class="see_through_block m_15 m_t_5 p_10 t_l f_0 p_r">
      <div class="name_block f_l f_16">NOSTAR</div>
      <div class="rating_block">14000</div>
      <input type="hidden" name="idx" value="345678901234567" />
    </div>
  </body>`;

  const parsed = parseFriendList(html);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].awakeningCount, 893);
  assert.equal(parsed[1].awakeningCount, 0);
  assert.equal(parsed[2].awakeningCount, null);

  const reportedFriends = parsed.map(toBotStatusFriend);
  assert.equal(reportedFriends[0].awakeningCount, 893);
  assert.equal(reportedFriends[1].awakeningCount, 0);
  assert.equal(reportedFriends[2].awakeningCount, null);
  assert.equal("isFavorite" in reportedFriends[0], false);

  const validated = ReportBotStatusBodySchema.parse({
    bots: [
      {
        friendCode: "848172199864100",
        available: true,
        friendCount: reportedFriends.length,
        friendsUpdatedAt: new Date("2026-12-21T00:00:00.000Z").toISOString(),
        friends: reportedFriends,
      },
    ],
  });
  assert.equal(validated.bots[0].friends?.[0].awakeningCount, 893);
  assert.equal(validated.bots[0].friends?.[1].awakeningCount, 0);
  assert.equal(validated.bots[0].friends?.[2].awakeningCount, null);
});
