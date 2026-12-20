// Tests of the avatars (js/avatar.js, avatarSeed() and the pictures in
// js/chats.js). The vectors freeze the drawing: a change of the code that
// changes a picture changes everyone's pictures, and then needs a new
// label (freesia/avatar/v2), not new vectors. The seeds were checked with
// Python's hashlib.blake2b(label, key=secret, digest_size=32).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { person, avatarSeed, chatPicture, memberPicture } from '../js/avatar.js';

const hex = (b) => Buffer.from(b).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const FROM = 'AAECAwQFBgcICQoLDA0ODw';

// secret, then the seed of a direct chat and the SHA-256 of the SVG of a
// direct chat, a group and the member FROM of a group with that secret
const VECTORS = [
  [new Uint8Array(32).map((_, i) => i),
    '04568f89a5b1181351bd388c25529537d0940185e29c2ea31715116b537df7c3',
    '02b4c45a28e7e18153443f194d164e088ecb3ac39d1a4924d57b34be836827de',
    'de3b23dea69bc6241d43f9dfea85a4563640475b3f31ec66d8beaf3045c9a60b',
    '30f8ab5815f5aad505b1fdb98ca8ed317ab2fa27dec16378f708e87bc26c3bee'],
  [new Uint8Array(32).fill(0xff),
    '9795387b77cd547d0ec9c727e52563ad5c16a5175b85c61613ed85839cea8444',
    '8600145bdc68f800644e81d04bdb8ebb17e1d42511cdf10f45aba6031f8eb37b',
    'ed41003def1176fe286ed186f4c2bd5cd41877d6c7a30470258e166edf1df33b',
    '7df63efeb96a5de203b9f49cdd0ac0b1f1c41c8c2c02c5a11c459919d6a44eaa'],
  [new Uint8Array(32).map((_, i) => (i * 37 + 11) & 255),
    '8857cb71f43c0f93e99bcd0b85b445a6af09da6cdffe120c01ce601f42fad03a',
    '1eaffac846878327c207771d8012e4208a0a4de2d4eaa14d17d7bf17966021c2',
    '5ed1d20452eb7d20a4312d05a624dfddf26a56158f557e0e55867b6acc925f93',
    '94f017593e5b1de6a01e6d613aa972ba16b02bec9d345fa11015cb9f2403e38f'],
];

test('avatar vectors: the seed and the pictures stay as frozen', () => {
  for (const [secret, seed, direct, group, member] of VECTORS) {
    assert.equal(hex(avatarSeed(secret)), seed);
    assert.equal(sha(chatPicture(secret, 'direct')), direct);
    assert.equal(sha(chatPicture(secret, 'group')), group);
    assert.equal(sha(memberPicture(secret, FROM)), member);
  }
});

test('avatar pictures are well formed SVG with no style attribute', () => {
  for (let i = 0; i < 300; i++) {
    const secret = new Uint8Array(32).map((_, j) => (i * 131 + j * 7 + (i >> 3)) & 255);
    for (const svg of [chatPicture(secret, 'direct'), chatPicture(secret, 'group'), memberPicture(secret, FROM)]) {
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="[-\d. ]+">.*<\/svg>$/);
      assert.doesNotMatch(svg, /NaN|undefined|style=|<script|href/);
    }
  }
});

test('avatar pictures differ between chats, members and kinds', () => {
  const a = new Uint8Array(32).fill(1);
  const b = Uint8Array.from(a);
  b[31] ^= 1; // one bit apart
  assert.notEqual(chatPicture(a, 'direct'), chatPicture(b, 'direct'));
  assert.notEqual(memberPicture(a, FROM), memberPicture(a, FROM + 'A'));
  // a member's picture is not the chat's, nor the same member's in another group
  assert.notEqual(memberPicture(a, FROM), chatPicture(a, 'direct'));
  assert.notEqual(memberPicture(a, FROM), memberPicture(b, FROM));
  // the same secret always gives the same picture
  assert.equal(chatPicture(a, 'group'), chatPicture(Uint8Array.from(a), 'group'));
});

test('person draws only from its seed', () => {
  const seed = new Uint8Array(32).map((_, i) => 255 - i);
  assert.equal(person(seed), person(Uint8Array.from(seed)));
  assert.ok(person(seed, { bare: true }).length < person(seed).length);
});
