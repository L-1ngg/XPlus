import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanShareUrl, safeWebUrl, statusId } from '../shared/url';
import { validateRequest } from '../shared/validate';
import type { PostSnapshot } from '../shared/types';

function sampleSnapshot(postId = '1890000000000000001'): PostSnapshot {
  return {
    postId,
    permalink: `https://x.com/alice/status/${postId}`,
    authorHandle: 'alice',
    authorName: 'Alice',
    avatarUrl: 'https://pbs.twimg.com/profile_images/1/avatar.jpg',
    text: 'Hello XPlus world!',
    textState: 'full',
    postedAt: Date.now() - 60_000,
    media: [{ kind: 'image', previewUrl: 'https://pbs.twimg.com/media/sample.jpg' }],
    quote: null,
    truncatedByLimit: false,
  };
}

describe('shared/url', () => {
  it('validates safe HTTP(S) URLs and rejects unsafe schemes or credentials', () => {
    assert.equal(safeWebUrl('https://x.com/alice/status/123'), 'https://x.com/alice/status/123');
    assert.equal(safeWebUrl('http://example.com/image.png'), 'http://example.com/image.png');
    assert.equal(safeWebUrl('javascript:alert(1)'), null);
    assert.equal(safeWebUrl('data:text/html,hi'), null);
    assert.equal(safeWebUrl('https://user:pass@x.com/alice/status/123'), null);
  });

  it('extracts statusId from valid x.com and twitter.com permalinks', () => {
    assert.equal(statusId('https://x.com/alice/status/1234567890'), '1234567890');
    assert.equal(statusId('https://twitter.com/i/web/status/987654321/photo/1'), '987654321');
    assert.equal(statusId('https://x.com/i/status/555555/video/2?s=20'), '555555');
    assert.equal(statusId('http://x.com/alice/status/1234567890'), null);
    assert.equal(statusId('https://example.com/alice/status/1234567890'), null);
    assert.equal(statusId('https://x.com:8443/alice/status/1234567890'), null);
  });

  it('removes only a and s parameters on matching tweet share URLs', () => {
    assert.equal(
      cleanShareUrl('https://x.com/alice/status/100?s=20&t=keep_me&a=1#top', '100'),
      'https://x.com/alice/status/100?t=keep_me#top',
    );
    assert.equal(
      cleanShareUrl('https://x.com/alice/status/100?%73=20&%61=2', '100'),
      'https://x.com/alice/status/100',
    );
    // Preserves identical string when no target params exist
    const clean = 'https://x.com/alice/status/100?ref_src=twsrc%5Etfw#frag';
    assert.equal(cleanShareUrl(clean, '100'), clean);
    // Leaves non-matching postId untouched
    assert.equal(
      cleanShareUrl('https://x.com/alice/status/999?s=20', '100'),
      'https://x.com/alice/status/999?s=20',
    );
  });
});

describe('shared/validate', () => {
  it('accepts valid requests and rejects malformed or unauthorized payloads', () => {
    const valid = validateRequest({
      version: 1,
      requestId: 'req-1',
      type: 'HISTORY_INGEST',
      payload: {
        mode: 'detail',
        events: [{
          kind: 'observe',
          contextId: 'ctx-1',
          episodeId: 'ctx-1:1890000000000000001',
          observedAt: Date.now(),
          contentObservedAt: Date.now(),
          snapshot: sampleSnapshot(),
        }],
      },
    });
    assert.equal(valid.type, 'HISTORY_INGEST');

    // Rejects mismatched postId vs permalink
    assert.throws(() => validateRequest({
      version: 1,
      requestId: 'req-2',
      type: 'HISTORY_INGEST',
      payload: {
        mode: 'detail',
        events: [{
          kind: 'observe',
          contextId: 'ctx-1',
          episodeId: 'ctx-1:1',
          observedAt: Date.now(),
          contentObservedAt: Date.now(),
          snapshot: { ...sampleSnapshot('111'), permalink: 'https://x.com/alice/status/222' },
        }],
      },
    }));

    // Rejects batch delete > 1000 postIds
    assert.throws(() => validateRequest({
      version: 1,
      requestId: 'req-3',
      type: 'HISTORY_DELETE',
      payload: {
        accountKey: 'handle:alice',
        expectedDeleteEpoch: 0,
        postIds: Array.from({ length: 1001 }, (_, index) => String(index + 1)),
      },
    }));
  });
});
