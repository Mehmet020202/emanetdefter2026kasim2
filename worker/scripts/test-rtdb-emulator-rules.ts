import assert from 'node:assert/strict';

const emulatorHost = process.env.FIREBASE_DATABASE_EMULATOR_HOST || '';
if (!emulatorHost.startsWith('127.0.0.1:') && !emulatorHost.startsWith('localhost:')) {
  throw new Error(
    `Refusing to run: FIREBASE_DATABASE_EMULATOR_HOST must be local (got "${emulatorHost}")`,
  );
}

const projectId = 'demo-emanetdefteri';
const namespace = `${projectId}-default-rtdb`;
const baseUrl = `http://${emulatorHost}`;

function b64u(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function makeEmulatorJwt(uid: string, claims: Record<string, unknown> = {}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'none', typ: 'JWT' };
  const payload = {
    iss: `https://securetoken.google.com/${projectId}`,
    aud: projectId,
    auth_time: nowSec,
    user_id: uid,
    sub: uid,
    iat: nowSec,
    exp: nowSec + 3600,
    firebase: { sign_in_provider: 'custom', identities: {} },
    ...claims,
  };
  return `${b64u(header)}.${b64u(payload)}.`;
}

async function rtdbReq(
  method: 'GET' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  opts: { auth?: string; accessToken?: string; body?: unknown } = {},
): Promise<{ status: number; json: unknown }> {
  const url = new URL(`${baseUrl}/${path.replace(/^\/+/, '')}.json`);
  url.searchParams.set('ns', namespace);
  if (opts.auth) url.searchParams.set('auth', opts.auth);
  if (opts.accessToken) url.searchParams.set('access_token', opts.accessToken);

  const res = await fetch(url.toString(), {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function main() {
  const uidA = 'uid_emu_owner';
  const uidB = 'uid_emu_other';

  const browserTokenA = makeEmulatorJwt(uidA, {});
  const coordinatorTokenA = makeEmulatorJwt(uidA, { katipCoordinator: true });
  const coordinatorTokenB = makeEmulatorJwt(uidB, { katipCoordinator: true });

  // Reset emulator DB with owner access token
  await rtdbReq('DELETE', '', { accessToken: 'owner' });

  const validCustomer = {
    id: 'c1',
    ad: 'Ahmet',
    soyad: 'Yılmaz',
    sira: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const validType = {
    id: 't1',
    isim: 'Has Altın',
    takipSekli: 'gram',
    sembol: 'Au',
    renk: '#B38B3F',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const validEmanet = {
    id: 'e1',
    musteriId: 'c1',
    turId: 't1',
    islemTipi: 'emanet-birak',
    miktar: 25,
    tarih: '2026-01-02T00:00:00.000Z',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
  const validDebt = {
    id: 'd1',
    musteriId: 'c1',
    turId: 't1',
    islemTipi: 'borc-ver',
    miktar: 10,
    tarih: '2026-01-02T00:00:00.000Z',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  // 1. Unauthenticated read/write MUST fail (401)
  const unauthRead = await rtdbReq('GET', `users/${uidA}`);
  assert.equal(unauthRead.status, 401, 'Unauthenticated GET must be rejected');
  const unauthWrite = await rtdbReq('PUT', `users/${uidA}/customers/c1`, { body: validCustomer });
  assert.equal(unauthWrite.status, 401, 'Unauthenticated PUT must be rejected');

  // 2. Direct browser token (no katipCoordinator claim) MUST fail on every collection & shallow root
  for (const [path, body] of [
    [`users/${uidA}`, { customers: { c1: validCustomer } }],
    [`users/${uidA}/customers/c1`, validCustomer],
    [`users/${uidA}/emanets/e1`, validEmanet],
    [`users/${uidA}/debts/d1`, validDebt],
    [`users/${uidA}/emanetTypes/t1`, validType],
    [`users/${uidA}/settings/theme`, 'dark'],
    [`users/${uidA}/trash/tr1`, { id: 'tr1', type: 'emanet', originalId: 'e1', deletedAt: 'x', expiresAt: 'y' }],
    [`users/${uidA}/katipLogs/log1`, { actionId: 'log1' }],
    [`users/${uidA}/katipRevoked/e1`, true],
    [`users/${uidA}/katipMutations/m1`, { actionId: 'm1' }],
  ] as const) {
    const res = await rtdbReq('PUT', path, { auth: browserTokenA, body });
    assert.equal(res.status, 401, `Browser token MUST be blocked on ${path} (got ${res.status})`);
  }

  // Browser multi-path PATCH on users/$uidA MUST also fail
  const browserPatch = await rtdbReq('PATCH', `users/${uidA}`, {
    auth: browserTokenA,
    body: { 'emanets/e1': validEmanet, 'settings/theme': 'dark' },
  });
  assert.equal(browserPatch.status, 401, 'Browser multi-path PATCH must be rejected');

  // 3. Cross-UID coordinator token MUST fail
  const crossUid = await rtdbReq('PUT', `users/${uidA}/emanets/e1`, {
    auth: coordinatorTokenB,
    body: validEmanet,
  });
  assert.equal(crossUid.status, 401, 'Cross-UID coordinator PUT must be rejected');

  // 4. Coordinator token on shallow users/$uidA PUT MUST fail (only leaf collections allow writes)
  const shallowCoordPut = await rtdbReq('PUT', `users/${uidA}`, {
    auth: coordinatorTokenA,
    body: { customers: { c1: validCustomer } },
  });
  assert.equal(shallowCoordPut.status, 401, 'Coordinator shallow PUT on users/$uid must be rejected');

  // 5. Coordinator token on valid leaf paths succeeds
  assert.equal((await rtdbReq('PUT', `users/${uidA}/customers/c1`, { auth: coordinatorTokenA, body: validCustomer })).status, 200);
  assert.equal((await rtdbReq('PUT', `users/${uidA}/emanetTypes/t1`, { auth: coordinatorTokenA, body: validType })).status, 200);
  assert.equal((await rtdbReq('PUT', `users/${uidA}/emanets/e1`, { auth: coordinatorTokenA, body: validEmanet })).status, 200);
  assert.equal((await rtdbReq('PUT', `users/${uidA}/debts/d1`, { auth: coordinatorTokenA, body: validDebt })).status, 200);
  assert.equal((await rtdbReq('PUT', `users/${uidA}/settings/theme`, { auth: coordinatorTokenA, body: 'dark' })).status, 200);

  // 6. Browser token CAN read own data
  const ownerRead = await rtdbReq('GET', `users/${uidA}/customers/c1`, { auth: browserTokenA });
  assert.equal(ownerRead.status, 200);
  assert.deepEqual(ownerRead.json, validCustomer);

  // Cross-UID read MUST fail
  const otherRead = await rtdbReq('GET', `users/${uidA}/customers/c1`, { auth: coordinatorTokenB });
  assert.equal(otherRead.status, 401);

  // 7. Malformed payloads rejected by .validate rules (negative miktar, invalid islemTipi, invalid theme, unallowed collection)
  const badEmanet = await rtdbReq('PUT', `users/${uidA}/emanets/e_bad`, {
    auth: coordinatorTokenA,
    body: { ...validEmanet, id: 'e_bad', miktar: -5 },
  });
  assert.equal(badEmanet.status, 401, 'Negative miktar must fail .validate rule');

  const badSettings = await rtdbReq('PUT', `users/${uidA}/settings/theme`, {
    auth: coordinatorTokenA,
    body: 'hacker-theme',
  });
  assert.equal(badSettings.status, 401, 'Invalid theme must fail .validate rule');

  const unknownCol = await rtdbReq('PUT', `users/${uidA}/evilNode/x1`, {
    auth: coordinatorTokenA,
    body: { hack: true },
  });
  assert.equal(unknownCol.status, 401, 'Unknown collection under users/$uid must be rejected');

  // 8. katipRevoked barrier blocks BOTH single PUT and atomic multi-path PATCH without partial writes!
  assert.equal(
    (await rtdbReq('PUT', `users/${uidA}/katipRevoked/e_revoked`, { auth: coordinatorTokenA, body: true })).status,
    200,
  );
  const revokedPut = await rtdbReq('PUT', `users/${uidA}/emanets/e_revoked`, {
    auth: coordinatorTokenA,
    body: { ...validEmanet, id: 'e_revoked' },
  });
  assert.equal(revokedPut.status, 401, 'PUT on revoked ID must fail');

  const revokedPatch = await rtdbReq('PATCH', `users/${uidA}`, {
    auth: coordinatorTokenA,
    body: {
      'emanets/e_revoked': { ...validEmanet, id: 'e_revoked' },
      'katipMutations/e_revoked': { actionId: 'e_revoked', status: 'completed' },
      'customers/c_should_not_exist': { ...validCustomer, id: 'c_should_not_exist' },
    },
  });
  assert.equal(revokedPatch.status, 401, 'Multi-path PATCH touching revoked ID must fail atomically');

  const checkPartial = await rtdbReq('GET', `users/${uidA}/customers/c_should_not_exist`, {
    auth: browserTokenA,
  });
  assert.equal(checkPartial.status, 200);
  assert.equal(checkPartial.json, null, 'Failed PATCH must leave zero partial writes');

  // 9. Multi-path PATCH delete + trash + sentinel succeeds when NOT revoked
  const deletePatch = await rtdbReq('PATCH', `users/${uidA}`, {
    auth: coordinatorTokenA,
    body: {
      'emanets/e1': null,
      'trash/tr_e1': {
        id: 'tr_e1',
        originalId: 'e1',
        type: 'emanet',
        data: validEmanet,
        deletedAt: '2026-01-03T00:00:00.000Z',
        expiresAt: '2026-02-02T00:00:00.000Z',
      },
      'katipMutations/ledger_del_1': { actionId: 'ledger_del_1', status: 'completed' },
    },
  });
  assert.equal(deletePatch.status, 200, 'Atomic multi-path delete/trash/sentinel PATCH must succeed');

  const afterDelRead = await rtdbReq('GET', `users/${uidA}/emanets/e1`, { auth: browserTokenA });
  assert.equal(afterDelRead.json, null);

  console.log('ALL RTDB EMULATOR SECURITY RULE CHECKS PASSED (9/9 groups)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
