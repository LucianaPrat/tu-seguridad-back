import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';

/** `YYYY-MM-DD`; calendar validity is checked by the service, which owns the zone. */
const ISO_DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export class RecordingsQueryDto {
  @ApiProperty({
    example: '2026-12-12',
    description:
      'Calendar day, interpreted in the recorder time zone (`Dvr.timezone`), ' +
      'not in UTC and not in the caller zone.',
  })
  @Matches(ISO_DAY, { message: 'day must be an ISO date (YYYY-MM-DD)' })
  day!: string;
}

export class RecordedSegmentDto {
  @ApiProperty({ example: '2026-12-12T13:50:00.000Z' })
  start!: string;

  @ApiProperty({ example: '2026-12-12T15:50:00.000Z' })
  end!: string;
}

export class RecordingMarkerDto {
  @ApiProperty({ description: 'The alert event id.' })
  eventId!: string;

  @ApiProperty({
    example: '2026-12-12T14:03:21.000Z',
    description: 'When the event was detected.',
  })
  at!: string;

  @ApiProperty({ enum: ['intruder', 'suspicious'] })
  level!: 'intruder' | 'suspicious';
}

export class RecordingsDto {
  @ApiProperty({
    example: 'America/Montevideo',
    description: 'The recorder zone the requested day was cut in.',
  })
  timezone!: string;

  @ApiProperty({
    type: [RecordedSegmentDto],
    description:
      'Recorded footage inside the day, clipped to its bounds, sorted, with ' +
      'adjacent or overlapping blocks merged.',
  })
  segments!: RecordedSegmentDto[];

  @ApiProperty({
    type: [RecordingMarkerDto],
    description: 'This space alerts for the camera that fall inside the day.',
  })
  markers!: RecordingMarkerDto[];
}
