import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProfile, normalizeUsername, parseAvatarDataUrl, projectExactDiscovery, projectProfile, updateProfile } from '../packages/shared/src/profile.ts';

const createOwner = () => createProfile('account-a', 'alice-dev', '2026-01-02T03:04:05.000Z');
const stranger = { accountId: 'account-b', friendship: 'available' as const };
const friend = { accountId: 'account-b', friendship: 'friend' as const };

test('canonical usernames follow GitHub-like case-insensitive identity rules', () => {
  assert.equal(normalizeUsername(' Alice-Dev '), 'alice-dev');
  for (const invalid of ['ab', '-alice', 'alice-', 'alice--dev', 'alice.dev', '你好']) assert.equal(normalizeUsername(invalid), null);
  assert.throws(() => createProfile('a', 'Alice', '2026-01-01T00:00:00.000Z'));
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

test('profile starts with username nickname and conservative privacy', () => {
  const owner = createOwner();
  assert.equal(owner.nickname, owner.username);
  assert.deepEqual(projectProfile(owner, stranger), null);
  assert.deepEqual(projectProfile(owner, { accountId: 'account-a', friendship: 'available' }), {
    username: 'alice-dev', avatar: null, nickname: 'alice-dev', bio: '', joinedAt: '2026-01-02T03:04:05.000Z',
  });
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

test('friends receive allowed metadata and presence only after opt-in', () => {
  const owner = createOwner();
  owner.privacy.profile = 'friends';
  owner.privacy.nickname = 'friends';
  owner.privacy.bio = 'friends';
  owner.privacy.joinedAt = 'friends';
  owner.bio = 'Maintains secure tooling';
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

test('only the owner can update the profile and username stays immutable', () => {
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
