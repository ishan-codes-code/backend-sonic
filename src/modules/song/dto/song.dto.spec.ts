import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PlaySongDto } from './song.dto';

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
