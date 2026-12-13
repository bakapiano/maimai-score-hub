// Read-only, server-side anonymizing sampler for the MongoDB -> PostgreSQL
// migration rehearsal. Runs inside `backend-mongo-1` via mongosh and prints
// one relaxed-EJSON line per document: {"c":"<collection>","d":{...}}.
//
// PII policy (applied BEFORE any byte leaves Server 5):
//   * friend codes      -> sequential pseudonyms (players 9..., bots 8..., others 7...)
//   * ObjectIds (_id / ownerUserId / userId) -> fresh random ObjectIds (consistent map)
//   * cabinet user ids  -> 10000000 + n
//   * usernames / profile names / titles -> "player_n" / "Player n" / null
//   * password hashes, import tokens, session/QR tokens, qrCode payloads -> dropped
//   * upstream response bodies and large scrape results -> dropped
// Nothing is written to MongoDB.

const SAMPLE_USERS = Number(typeof sampleUsers !== 'undefined' ? sampleUsers : 45);
const SCORE_CHANGES_LIMIT = 15000;
const JOBS_LIMIT = 400;
const AUTO_TASKS_LIMIT = 3000;
const PROBER_JOBS_LIMIT = 600;

const fcMap = new Map();
let playerSeq = 0;
let botSeq = 0;
let otherSeq = 0;
function mapFc(fc, kind) {
  if (fc === null || fc === undefined || fc === '') return fc ?? null;
  const key = String(fc);
  if (fcMap.has(key)) return fcMap.get(key);
  let v;
  if (kind === 'player') v = '9' + String(++playerSeq).padStart(14, '0');
  else if (kind === 'bot') v = '8' + String(++botSeq).padStart(14, '0');
  else v = '7' + String(++otherSeq).padStart(14, '0');
  fcMap.set(key, v);
  return v;
}
const oidMap = new Map();
function mapOid(id) {
  if (id === null || id === undefined) return id ?? null;
  const key = String(id);
  if (!oidMap.has(key)) oidMap.set(key, new ObjectId());
  return oidMap.get(key);
}
const cabMap = new Map();
function mapCab(id) {
  if (id === null || id === undefined) return id ?? null;
  const key = String(id);
  if (!cabMap.has(key)) cabMap.set(key, 10000000 + cabMap.size + 1);
  return cabMap.get(key);
}
function anonProfile(p, n) {
  if (!p || typeof p !== 'object') return p ?? null;
  return {
    avatarUrl: p.avatarUrl ?? null,
    title: p.title ? 'redacted-title' : null,
    titleColor: p.titleColor ?? null,
    username: `Player ${n}`,
    rating: p.rating ?? null,
    ratingBgUrl: p.ratingBgUrl ?? null,
    courseRankUrl: p.courseRankUrl ?? null,
    classRankUrl: p.classRankUrl ?? null,
    awakeningCount: p.awakeningCount ?? null,
  };
}
function emit(c, d) {
  print(EJSON.stringify({ c, d }, { relaxed: true }));
}

// ---- 1. pick sampled players (random syncs with real score volume) -------
const picked = db.syncs
  .aggregate(
    [
      { $sample: { size: SAMPLE_USERS * 3 } },
      { $project: { friendCode: 1, n: { $size: { $ifNull: ['$scores', []] } } } },
    ],
    { maxTimeMS: 60000 },
  )
  .toArray()
  .filter((s) => s.n >= 300)
  .slice(0, SAMPLE_USERS);
const realFcs = picked.map((s) => s.friendCode);
realFcs.forEach((fc) => mapFc(fc, 'player'));

// bots first so their pseudonyms are stable
const bots = db.bot_statuses.find({}).toArray();
bots.forEach((b) => mapFc(b.friendCode, 'bot'));

// ---- 2. users --------------------------------------------------------------
const users = db.userentities.find({ friendCode: { $in: realFcs } }).toArray();
const realUserIds = users.map((u) => u._id);
users.forEach((u, i) => {
  const n = realFcs.indexOf(u.friendCode) + 1;
  emit('userentities', {
    _id: mapOid(u._id),
    friendCode: mapFc(u.friendCode, 'player'),
    username: u.username ? `player_${n}` : null,
    passwordHash: null,
    passwordUpdatedAt: u.passwordUpdatedAt ?? null,
    divingFishImportToken: u.divingFishImportToken ? 'redacted-df-token' : null,
    lxnsImportToken: u.lxnsImportToken ? 'redacted-lxns-token' : null,
    profile: anonProfile(u.profile, n),
    profileRatingScoreVersion: u.profileRatingScoreVersion ?? null,
    lastActiveAt: u.lastActiveAt ?? null,
    cabinetUserId: mapCab(u.cabinetUserId),
    autoUpdate: Boolean(u.autoUpdate),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  });
});

// ---- 3. syncs (full embedded scores) --------------------------------------
db.syncs.find({ friendCode: { $in: realFcs } }).forEach((s) => {
  emit('syncs', {
    _id: mapOid(s._id),
    id: s.id,
    friendCode: mapFc(s.friendCode, 'player'),
    ownerUserId: mapOid(s.ownerUserId),
    jobId: s.jobId ?? null,
    scores: s.scores ?? [],
    lastSourceType: s.lastSourceType ?? null,
    lastSourceId: s.lastSourceId ?? null,
    lastMergedAt: s.lastMergedAt ?? null,
    scoreUpdatedAt: s.scoreUpdatedAt ?? null,
    __v: s.__v ?? 0,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  });
});

// ---- 4. score_changes (most recent N for sampled players) ------------------
db.score_changes
  .find({ friendCode: { $in: realFcs } })
  .sort({ observedAt: -1 })
  .limit(SCORE_CHANGES_LIMIT)
  .maxTimeMS(120000)
  .forEach((c) => {
    const { _id, ...rest } = c;
    emit('score_changes', {
      ...rest,
      _id: mapOid(_id),
      friendCode: mapFc(c.friendCode, 'player'),
      ownerUserId: mapOid(c.ownerUserId),
    });
  });

// ---- 5. catalog (public data, full) ----------------------------------------
db.musics.find({}).forEach((m) => emit('musics', m));
db.music_aliases.find({}).forEach((a) => emit('music_aliases', a));
db.android_app_releases.find({}).forEach((r) => emit('android_app_releases', r));
db.android_app_release_policies.find({}).forEach((r) => emit('android_app_release_policies', r));
db.dxnet_routing_control.find({}).forEach((r) =>
  emit('dxnet_routing_control', {
    ...r,
    botAllowlist: Array.isArray(r.botAllowlist) ? r.botAllowlist.map((f) => mapFc(f, 'bot')) : r.botAllowlist ?? null,
    claimCanaryByFlow: r.claimCanaryByFlow && Array.isArray(r.claimCanaryByFlow.manual_update)
      ? { ...r.claimCanaryByFlow, manual_update: r.claimCanaryByFlow.manual_update.map((f) => mapFc(f, 'other')) }
      : r.claimCanaryByFlow ?? {},
  }),
);
db.daily_product_metrics.find({}).forEach((d) => emit('daily_product_metrics', d));

// ---- 6. bot_statuses (friends list reduced to sampled players) -------------
bots.forEach((b) => {
  const friends = (b.friends ?? [])
    .filter((f) => fcMap.has(String(f.friendCode)) && String(fcMap.get(String(f.friendCode))).startsWith('9'))
    .map((f) => ({ friendCode: mapFc(f.friendCode), userName: 'redacted', rating: f.rating ?? null }));
  emit('bot_statuses', {
    _id: mapOid(b._id),
    friendCode: mapFc(b.friendCode, 'bot'),
    available: b.available,
    lastReportedAt: b.lastReportedAt,
    friendCount: b.friendCount ?? null,
    friendsUpdatedAt: b.friendsUpdatedAt ?? null,
    friends,
    remark: b.remark ? 'redacted-remark' : null,
    cabinetUserId: mapCab(b.cabinetUserId),
    workerId: b.workerId ?? null,
    revision: b.revision ?? null,
    consumersReady: b.consumersReady ?? [],
  });
});

// ---- 7. ops/queue samples ---------------------------------------------------
db.jobs
  .find({ friendCode: { $in: realFcs } }, { result: 0 })
  .sort({ createdAt: -1 })
  .limit(JOBS_LIMIT)
  .forEach((j) => {
    const { _id, ...rest } = j;
    emit('jobs', {
      ...rest,
      _id: mapOid(_id),
      friendCode: mapFc(j.friendCode, 'player'),
      botUserFriendCode: mapFc(j.botUserFriendCode, 'bot'),
      profile: j.profile ? anonProfile(j.profile, 0) : undefined,
      cabinetFriendship: j.cabinetFriendship
        ? { ...j.cabinetFriendship, botFriendCode: mapFc(j.cabinetFriendship.botFriendCode, 'bot') }
        : j.cabinetFriendship ?? null,
      result: undefined,
    });
  });

db.prober_export_states.find({ friendCode: { $in: realFcs } }).forEach((s) => {
  const providers = {};
  for (const [k, v] of Object.entries(s.providers ?? {})) {
    providers[k] = v ? { ...v, result: v.result ? { ...v.result, response: undefined } : v.result ?? null } : v;
  }
  emit('prober_export_states', {
    ...s,
    _id: mapOid(s._id),
    friendCode: mapFc(s.friendCode, 'player'),
    ownerUserId: mapOid(s.ownerUserId),
    providers,
  });
});

db.prober_export_jobs
  .find({ friendCode: { $in: realFcs } })
  .sort({ createdAt: -1 })
  .limit(PROBER_JOBS_LIMIT)
  .forEach((j) => {
    const result = {};
    for (const [k, v] of Object.entries(j.result ?? {})) {
      result[k] = v ? { ...v, response: undefined } : v;
    }
    emit('prober_export_jobs', {
      ...j,
      _id: mapOid(j._id),
      friendCode: mapFc(j.friendCode, 'player'),
      ownerUserId: mapOid(j.ownerUserId),
      result: j.result ? result : null,
    });
  });

db.auto_update_probe_states.find({ friendCode: { $in: realFcs } }).forEach((s) =>
  emit('auto_update_probe_states', {
    ...s,
    _id: mapOid(s._id),
    friendCode: mapFc(s.friendCode, 'player'),
    cabinetUserId: mapCab(s.cabinetUserId),
  }),
);

db.auto_update_tasks
  .find({ friendCode: { $in: realFcs } })
  .sort({ createdAt: -1 })
  .limit(AUTO_TASKS_LIMIT)
  .maxTimeMS(60000)
  .forEach((t) =>
    emit('auto_update_tasks', {
      ...t,
      _id: mapOid(t._id),
      friendCode: mapFc(t.friendCode, 'player'),
      cabinetUserId: mapCab(t.cabinetUserId),
    }),
  );

db.auto_update_runs
  .find({})
  .sort({ triggeredAt: -1 })
  .limit(300)
  .forEach((r) => emit('auto_update_runs', { ...r, _id: mapOid(r._id), ranOn: 'redacted-host' }));

db.sdgb_jobs
  .find({})
  .sort({ createdAt: -1 })
  .limit(100)
  .forEach((j) =>
    emit('sdgb_jobs', {
      ...j,
      _id: mapOid(j._id),
      payload: { redacted: true, jobType: j.jobType },
      result: null,
      resultSummary: null,
      idempotencyKey: j.idempotencyKey ? `idem-${String(j.id)}` : null,
      ownerUserId: j.ownerUserId ? String(mapOid(j.ownerUserId)) : null,
      ownerFriendCode: mapFc(j.ownerFriendCode, 'other'),
      executionToken: j.executionToken ? 'redacted' : null,
      completionExecutionHash: j.completionExecutionHash ? 'redacted' : null,
    }),
  );

db.stats_card_shares.find({ userId: { $in: realUserIds.map(String) } }).forEach((s) =>
  emit('stats_card_shares', {
    ...s,
    _id: mapOid(s._id),
    userId: String(mapOid(s.userId)),
    code: s.code ? `code${String(Math.floor(Math.random() * 1e9))}` : null,
  }),
);

print(EJSON.stringify({ c: '__meta', d: { sampledPlayers: realFcs.length, bots: bots.length, exportedAt: new Date() } }, { relaxed: true }));
