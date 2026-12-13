import { buildPrincipal } from '../../cross/common/jwt-payload.fixture';
import { buildData } from '../../cross/errors/either';
import { PlaybackController } from './playback.controller';

describe('PlaybackController', () => {
  it('stops the session as the caller and always answers success', async () => {
    const playbackService = { delete: jest.fn().mockResolvedValue(undefined) };
    const controller = new PlaybackController(playbackService as never);
    const user = buildPrincipal({ sub: 7, spaceId: 'space-uuid' });

    const result = await controller.remove(user, 'session-1');

    expect(playbackService.delete).toHaveBeenCalledWith(
      'session-1',
      'space-uuid',
      7,
    );
    expect(result).toEqual(buildData(null));
  });
});
