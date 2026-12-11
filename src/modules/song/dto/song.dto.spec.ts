import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CorrectSongDto, PlaySongDto } from './song.dto';

describe('PlaySongDto albumName', () => {
  it('trims string values', () => {
    const dto = plainToInstance(PlaySongDto, { albumName: '  Aashiqui 2  ' });

    expect(dto.albumName).toBe('Aashiqui 2');
  });

  it('leaves non-string values for IsString to reject instead of throwing', async () => {
    const dto = plainToInstance(PlaySongDto, { albumName: 123 });

    expect(dto.albumName).toBe(123);
    const errors = await validate(dto);
    expect(errors.some((error) => error.property === 'albumName')).toBe(true);
  });
});

describe('PlaySongDto youtubeId', () => {
  const validId = 'fsiPzT50ZiM';

  async function shapeErrors(input: Record<string, unknown>) {
    const dto = plainToInstance(PlaySongDto, input);
    const errors = await validate(dto);
    return errors.filter((error) => error.property === 'payloadShape');
  }

  it('accepts an 11-char video id', async () => {
    const dto = plainToInstance(PlaySongDto, { youtubeId: `  ${validId}  ` });

    expect(dto.youtubeId).toBe(validId);
    const errors = await validate(dto);
    expect(errors.some((error) => error.property === 'youtubeId')).toBe(false);
  });

  it.each([
    ['too short', 'abc123'],
    ['too long', 'fsiPzT50ZiMxx'],
    ['bad chars', 'fsiPzT50ZiM!'],
    ['number', 123],
  ])('rejects %s youtubeId values', async (_label, youtubeId) => {
    const dto = plainToInstance(PlaySongDto, { youtubeId });
    const errors = await validate(dto);

    expect(errors.some((error) => error.property === 'youtubeId')).toBe(true);
  });

  it('rejects { songId, youtubeId } metadata mixes', async () => {
    await expect(
      shapeErrors({ songId: 'song-1', youtubeId: validId }),
    ).resolves.toHaveLength(1);
  });

  it('rejects { songId, albumName } metadata mixes', async () => {
    await expect(
      shapeErrors({ songId: 'song-1', albumName: 'Aashiqui 2' }),
    ).resolves.toHaveLength(1);
  });

  it('accepts { trackName, artistName, youtubeId }', async () => {
    await expect(
      shapeErrors({
        trackName: 'Tum Hi Ho',
        artistName: 'Arijit Singh',
        youtubeId: validId,
      }),
    ).resolves.toHaveLength(0);
  });

  it('still rejects { trackName, artistName } alone', async () => {
    await expect(
      shapeErrors({ trackName: 'Tum Hi Ho', artistName: 'Arijit Singh' }),
    ).resolves.toHaveLength(1);
  });
});

describe('CorrectSongDto', () => {
  it('accepts a url', async () => {
    const dto = plainToInstance(CorrectSongDto, {
      url: 'https://youtu.be/fsiPzT50ZiM',
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it.each([[{}], [{ url: '' }], [{ url: 123 }], [{ url: 'x'.repeat(301) }]])(
    'rejects %p',
    async (input) => {
      const dto = plainToInstance(CorrectSongDto, input);
      const errors = await validate(dto);

      expect(errors.some((error) => error.property === 'url')).toBe(true);
    },
  );
});
