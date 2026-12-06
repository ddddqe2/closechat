import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProfile, normalizeUsername, parseAvatarDataUrl, projectExactDiscovery, projectProfile, updateProfile } from '../../packages/shared/src/profile.ts';

const createOwner = () => createProfile('account-a', 'alice-dev', '2026-01-02T03:04:05.000Z');
const stranger = { accountId: 'account-b', friendship: 'available' as const };
const friend = { accountId: 'account-b', friendship: 'friend' as const };

test('usernames follow GitHub rules and keep the case the owner typed', () => {
  assert.equal(normalizeUsername(' Alice-Dev '), 'Alice-Dev');
  assert.equal(normalizeUsername('a'), 'a');
  assert.equal(normalizeUsername('QZX'), 'QZX');
  for (const invalid of ['-alice', 'alice-', 'alice--dev', 'alice.dev', '你好', 'a'.repeat(40)]) {
    assert.equal(normalizeUsername(invalid), null);
  }
  // Uniqueness is case-insensitive, storage is not: the display form survives.
  const owner = createProfile('a', 'Alice', '2026-01-01T00:00:00.000Z');
  assert.equal(owner.username, 'Alice');
  assert.equal(owner.nickname, 'Alice');
});

test('avatar data URL enforces MIME, signature, canonical base64 and decoded byte limit', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(parseAvatarDataUrl(png), { ok: true, avatar: { mime: 'image/png', base64: png } });
  assert.deepEqual(parseAvatarDataUrl(null), { ok: true, avatar: null });
  for (const invalid of ['<svg></svg>', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,QUJD', 'data:image/png;base64,iVBORw0KGgo', 'data:image/png;base64,iVBORw0KGgp=', png + '\n']) {
    assert.deepEqual(parseAvatarDataUrl(invalid), { ok: false, error: 'invalid_avatar' });
  }
  const tooLarge = 'data:image/png;base64,' + 'A'.repeat(Math.ceil(512 * 1024 / 3) * 4);
  assert.deepEqual(parseAvatarDataUrl(tooLarge), { ok: false, error: 'avatar_too_large' });
});

test('profile starts public and is searchable with presence shared to friends', () => {
  const owner = createOwner();
  assert.equal(owner.nickname, owner.username);
  assert.deepEqual(owner.privacy, {
    profile: 'public', nickname: 'public', bio: 'public', joinedAt: 'public',
    isSearchable: true, sharesPresence: true,
  });
  assert.deepEqual(projectProfile(owner, { accountId: 'account-a', friendship: 'available' }), {
    username: 'alice-dev', avatar: null, nickname: 'alice-dev', bio: '', joinedAt: '2026-01-02T03:04:05.000Z',
  });
  assert.equal(projectProfile(owner, friend, 'online')?.presence, 'online', 'presence is shared by default');
});

test('public profile projects independently controlled metadata only', () => {
  const owner = createOwner();
  owner.privacy.profile = 'public';
  owner.privacy.nickname = 'public';
  owner.privacy.bio = 'friends';
  owner.privacy.joinedAt = 'self';
  owner.nickname = 'Alice';
  owner.bio = 'Maintains secure tooling';
  const publicView = projectProfile(owner, stranger);
  assert.deepEqual(publicView, { username: 'alice-dev', avatar: null, nickname: 'Alice' });
  assert.equal(JSON.stringify(publicView)?.includes('account-a'), false);
});

test('friends receive allowed metadata and presence according to the account choice', () => {
  const owner = createOwner();
  owner.privacy.profile = 'friends';
  owner.privacy.nickname = 'friends';
  owner.privacy.bio = 'friends';
  owner.privacy.joinedAt = 'friends';
  owner.bio = 'Maintains secure tooling';
  // Presence is shared by default; turning it off hides it from friends as well.
  owner.privacy.sharesPresence = false;
  const hidden = projectProfile(owner, friend, 'online');
  assert.equal(hidden?.bio, 'Maintains secure tooling');
  assert.equal(hidden?.joinedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(hidden?.presence, undefined);
  owner.privacy.sharesPresence = true;
  assert.equal(projectProfile(owner, friend, 'unknown')?.presence, 'unknown');
  assert.equal(projectProfile(owner, stranger, 'online'), null);
});

test('exact discovery hides disabled and non-existing profiles identically', () => {
  const owner = createOwner();
  assert.deepEqual(projectExactDiscovery('ALICE-DEV', owner, stranger), {
    username: 'alice-dev', avatar: null, relationship: 'available',
  });
  owner.privacy.isSearchable = false;
  assert.equal(projectExactDiscovery('alice-dev', owner, stranger), null);
  assert.equal(projectExactDiscovery('alice-dev', null, stranger), null);
  assert.deepEqual(projectExactDiscovery('alice-dev', owner, { accountId: 'account-a', friendship: 'available' })?.relationship, 'self');
});

test('private profile projection never returns account, message, device or key data', () => {
  const owner = createOwner();
  const enriched = {
    ...owner,
    messages: ['private body'],
    devices: [{ deviceId: 'device-a', authKey: 'secret' }],
  };
  const view = projectProfile(enriched, { accountId: 'account-a', friendship: 'available' });
  assert.deepEqual(Object.keys(view ?? {}).sort(), ['avatar', 'bio', 'joinedAt', 'nickname', 'username']);
  assert.equal(JSON.stringify(view)?.includes('private body'), false);
  assert.equal(JSON.stringify(view)?.includes('secret'), false);
});

test('only the owner can update the profile and the patch cannot smuggle identity', () => {
  const owner = createOwner();
  assert.deepEqual(updateProfile(owner, 'account-b', { nickname: 'Other' }), { ok: false, error: 'forbidden' });
  assert.deepEqual(updateProfile(owner, owner.accountId, { username: 'other-dev' }), { ok: false, error: 'invalid_patch' });
  const result = updateProfile(owner, owner.accountId, { nickname: ' Alice ', privacy: { isSearchable: false } });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile.username, 'alice-dev');
  assert.equal(result.profile.nickname, 'Alice');
  assert.equal(result.profile.privacy.isSearchable, false);
  assert.equal(owner.nickname, 'alice-dev');
  assert.equal(owner.privacy.isSearchable, true);
});

test('profile edits reject out-of-bounds text and invalid privacy without partial mutation', () => {
  const owner = createOwner();
  assert.deepEqual(updateProfile(owner, owner.accountId, { nickname: 'a'.repeat(49) }), { ok: false, error: 'invalid_nickname' });
  assert.deepEqual(updateProfile(owner, owner.accountId, { bio: 'a'.repeat(281) }), { ok: false, error: 'invalid_bio' });
  assert.deepEqual(updateProfile(owner, owner.accountId, { nickname: 'Alice', privacy: { sharesPresence: 'true' } }), { ok: false, error: 'invalid_privacy' });
  assert.equal(owner.nickname, 'alice-dev');
  assert.deepEqual(updateProfile(owner, owner.accountId, { privacy: { messages: 'public' } }), { ok: false, error: 'invalid_privacy' });
});
