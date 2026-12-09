import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SearchQueryDto } from './search.dto';

describe('SearchQueryDto', () => {
  it('trims q and defaults limit to 10', async () => {
    const dto = plainToInstance(SearchQueryDto, { q: '  tum hi ho  ' });

    expect(dto.q).toBe('tum hi ho');
    expect(dto.limit).toBe(10);
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it.each([
    ['missing', {}],
    ['blank', { q: '   ' }],
    ['too long', { q: 'x'.repeat(201) }],
  ])('rejects %s queries', async (_label, input) => {
    const dto = plainToInstance(SearchQueryDto, input);
    const errors = await validate(dto);

    expect(errors.some((error) => error.property === 'q')).toBe(true);
  });

  it.each([
    ['zero', 0],
    ['too big', 21],
  ])('rejects out-of-range limit %s', async (_label, limit) => {
    const dto = plainToInstance(SearchQueryDto, { q: 'x', limit });
    const errors = await validate(dto);

    expect(errors.some((error) => error.property === 'limit')).toBe(true);
  });

  it('coerces a numeric limit string', async () => {
    const dto = plainToInstance(SearchQueryDto, { q: 'x', limit: '5' });

    expect(dto.limit).toBe(5);
    await expect(validate(dto)).resolves.toHaveLength(0);
  });
});
