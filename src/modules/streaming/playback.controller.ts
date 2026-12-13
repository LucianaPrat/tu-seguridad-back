import {
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
} from '@nestjs/common';
import {
  ApiNoContentResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { ErrorCode } from '../../cross/common/constants';
import { CurrentUser } from '../../cross/decorators/current-user.decorator';
import { ApiFailures } from '../../cross/errors/api-failures.decorator';
import { buildData, Either } from '../../cross/errors/either';
import type { JwtPayload } from '../../cross/common/jwt-payload.type';
import { PlaybackService } from './playback.service';

@ApiTags('streaming')
@Controller('playback')
export class PlaybackController {
  constructor(private readonly playbackService: PlaybackService) {}

  @Delete(':sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Stop a playback session',
    description:
      'Removes the media-server path of a session the caller started. Idempotent: ' +
      "an unknown id, an already-stopped one and another user's all answer 204, so " +
      'the route discloses nothing about which sessions exist. Sessions also expire ' +
      'on their own after 90 s without a playlist request.',
  })
  @ApiParam({
    name: 'sessionId',
    description: 'The `sessionId` returned by `POST /cameras/:id/playback`.',
  })
  @ApiNoContentResponse({
    description: 'Stopped, or there was nothing to stop. Empty body.',
  })
  @ApiFailures({
    [ErrorCode.UNAUTHORIZED]: 'Missing or invalid bearer token.',
    [ErrorCode.FORBIDDEN]: 'Caller has not completed their profile.',
  })
  async remove(
    @CurrentUser() user: JwtPayload,
    @Param('sessionId') sessionId: string,
  ): Promise<Either<null>> {
    await this.playbackService.delete(sessionId, user.spaceId, user.sub);
    return buildData(null);
  }
}
