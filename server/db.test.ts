import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const dbPath = path.join('/tmp', `firehose-test-${process.pid}.db`);

describe('minute history', () => {
  let db: typeof import('./db');

  beforeAll(async () => {
    process.env.DATABASE_URL = dbPath;
    db = await import('./db');
  });

  afterAll(() => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${dbPath}${suffix}`); } catch {}
    }
  });

  it('initializes the stream on a fresh database with global and minute tables', async () => {
    const { FirehoseService } = await import('./firehose');
    const service = new FirehoseService();
    await service.initialize();
    try {
      expect(await db.getGlobalStats()).toBeNull();
      expect(await db.getRecentPosts()).toEqual([]);
      expect(service.getStats().totalPosts).toBe(0);
    } finally {
      await service.shutdown();
    }
  });

  it('creates, updates, and reads minute aggregates', async () => {
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    await db.upsertMinuteBucket(minute, { total: 10, positive: 3, neutral: 5, negative: 2 });
    await db.upsertMinuteBucket(minute, { total: 12, positive: 4, neutral: 6, negative: 2 });
    await db.upsertMinuteBucketsByLanguage(minute, new Map([
      ['en', { total: 8, positive: 3, neutral: 4, negative: 1 }],
      ['en-us', { total: 2, positive: 1, neutral: 1, negative: 0 }],
      ['es', { total: 5, positive: 4, neutral: 1, negative: 0 }],
    ]));
    await db.upsertMinuteBucketsByContentType(minute, new Map([['text', 9], ['image', 3]]));
    await db.upsertMinuteAccessibilityBucket(minute, {
      imagePosts: 3,
      images: 5,
      imagesWithAlt: 4,
      fullyDescribedImagePosts: 2,
      altCharacters: 80,
      altWords: 16,
    });

    const timeline = await db.getMinuteTimeline(5);
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({ postsCount: 12, positiveCount: 4 });
    expect((await db.getMinuteTimelineByLanguage(5, 5))[0]).toMatchObject({ language: 'en' });
    expect((await db.getMinuteTimelineForLanguage(5, 'en'))[0]).toMatchObject({
      postsCount: 10,
      positiveCount: 4,
      neutralCount: 5,
      negativeCount: 1,
    });
    expect(await db.getMinuteTimelineByContentType(5)).toHaveLength(2);
    expect((await db.getMinuteAccessibilityTimeline(5))[0]).toMatchObject({
      images: 5,
      imagesWithAlt: 4,
      fullyDescribedImagePosts: 2,
    });
    expect((await db.getMinuteCoverage()).bucketCount).toBe(1);
  });

  it('restores all minute dimensions and flushes an image-only post on shutdown', async () => {
    const { FirehoseService } = await import('./firehose');
    vi.useFakeTimers();
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    vi.setSystemTime(minute.getTime() + 40_000);
    const service = new FirehoseService();
    try {
      const counts = { total: 10, positive: 3, neutral: 5, negative: 2 };
      await db.updateGlobalStats({ totalPosts: 100, totalPositive: 30, totalNeutral: 50, totalNegative: 20 });
      await db.upsertMinuteBucket(minute, counts);
      await db.upsertMinuteBucketsByLanguage(minute, new Map([['en', counts]]));
      await db.upsertMinuteBucketsByContentType(minute, new Map([['image', 4]]));
      await db.upsertMinuteBucketsByLabel(minute, new Map([['example', 2]]));
      await db.upsertMinuteAccessibilityBucket(minute, {
        imagePosts: 4, images: 5, imagesWithAlt: 4, fullyDescribedImagePosts: 3, altCharacters: 20, altWords: 8,
      });
      await service.initialize();
      const post = vi.fn();
      service.on('post', post);
      service['handleMessage'](Buffer.from(JSON.stringify({
        kind: 'commit', did: 'did:plc:one',
        commit: {
          operation: 'create', collection: 'app.bsky.feed.post', rkey: 'photo',
          record: { text: '', langs: ['en'], embed: {
            $type: 'app.bsky.embed.images',
            images: ['A cat', 'A dog'].map(alt => ({ alt, image: { ref: { $link: 'bafyreitest' } } })),
          } },
        },
      })));
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ text: '', hasImages: true, sentimentAnalyzed: false }));
      await service.shutdown();
      expect(await db.getGlobalStats()).toMatchObject({ totalPosts: 101, totalNeutral: 50 });
      const bucket = await db.getMinuteBucket(minute);
      expect(bucket?.counts).toEqual({ ...counts, total: 11 });
      expect(bucket?.languages.get('en')).toEqual({ ...counts, total: 11 });
      expect(bucket?.contentTypes.get('image')).toBe(5);
      expect(bucket?.labels.get('example')).toBe(2);
      expect(bucket?.accessibility).toEqual({
        imagePosts: 5, images: 7, imagesWithAlt: 6, fullyDescribedImagePosts: 4, altCharacters: 30, altWords: 12,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
