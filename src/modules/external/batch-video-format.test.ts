import 'reflect-metadata';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ValidationPipe } from '@nestjs/common';
import { ExternalBatchCreateDto } from './external.controller';

// Cursia envía el formato dentro de cada video: no debe perderse con whitelist.
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true });
const meta = { type: 'body' as const, metatype: ExternalBatchCreateDto };

test('batch-create conserva video_format de cada video', async () => {
  const out = await pipe.transform(
    { videos: [{ title: 'a', content_txt: 'x', video_format: 'stage3d' }, { title: 'b', content_txt: 'y' }] },
    meta,
  );
  assert.equal(out.videos[0].video_format, 'stage3d');
  assert.equal(out.videos[1].video_format, undefined);
});

test('batch-create rechaza un formato desconocido', async () => {
  await assert.rejects(pipe.transform({ videos: [{ title: 'a', content_txt: 'x', video_format: 'raro' }] }, meta));
});
