import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsISO8601, Matches } from 'class-validator';

/**
 * The recorder honours RTSP `Scale` up to 16x, but its playback budget is
 * shared by every session: with one other playback running it answers
 * `453 Not Enough Bandwidth` to 8x and 16x (measured 2026-12-13). MediaMTX
 * then retries forever, so the client steps down when no frame arrives.
 */
export const PLAYBACK_SCALES = [1, 2, 3, 4, 8, 16] as const;

export class CreatePlaybackDto {
  @ApiProperty({
    example: '2026-12-12T14:03:21.000Z',
    description:
      'Where to start, as an instant (include the offset or `Z`). It must fall ' +
      'inside a recorded segment, else `NO_RECORDING`.',
  })
  @IsISO8601({ strict: true })
  // A bare local time would be read in the server zone, which is nobody's intent.
  @Matches(/(Z|[+-]\d{2}:?\d{2})$/i, {
    message: 'at must carry a UTC offset or Z',
  })
  at!: string;

  @ApiProperty({
    enum: PLAYBACK_SCALES,
    example: 1,
    description: 'Speed multiplier the recorder streams at.',
  })
  @IsIn(PLAYBACK_SCALES)
  scale!: (typeof PLAYBACK_SCALES)[number];
}

export class PlaybackSessionDto {
  @ApiProperty({
    description: 'Pass to `DELETE /playback/:sessionId` to stop.',
  })
  sessionId!: string;

  @ApiProperty({ enum: ['hls'] })
  protocol!: 'hls';

  @ApiProperty({
    example: 'http://127.0.0.1:8888/pb-6f1c.../index.m3u8',
    description:
      'The HLS playlist. Every request for it and its segments must carry the ' +
      'caller bearer token, exactly as for the live url.',
  })
  url!: string;

  @ApiProperty({ example: '2026-12-12T14:03:21.000Z' })
  startedAt!: string;

  @ApiProperty({
    enum: PLAYBACK_SCALES,
    description:
      'The effective scale, which may be lower than requested: the space has ' +
      'a total playback budget (`PLAYBACK_SCALE_BUDGET`) shared by its ' +
      'sessions, because the recorder and the owner uplink cap the total. ' +
      '1x is always granted. Compare it with what you asked for.',
  })
  scale!: number;
}
