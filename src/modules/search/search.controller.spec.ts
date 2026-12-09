import { SearchController } from './search.controller';

jest.mock('youtubei.js', () => ({
  Innertube: { create: jest.fn() },
}));

describe('SearchController', () => {
  it('delegates to the service with a default limit of 10', async () => {
    const searchService = { search: jest.fn().mockResolvedValue([]) };
    const controller = new SearchController(searchService as any);

    await controller.searchTracks({ q: 'tum hi ho' } as any);

    expect(searchService.search).toHaveBeenCalledWith('tum hi ho', 10);
  });

  it('passes an explicit limit through', async () => {
    const searchService = { search: jest.fn().mockResolvedValue([]) };
    const controller = new SearchController(searchService as any);

    await controller.searchTracks({ q: 'tum hi ho', limit: 3 } as any);

    expect(searchService.search).toHaveBeenCalledWith('tum hi ho', 3);
  });
});
