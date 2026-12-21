import { extractYoutubeId } from './youtube-url.util';

const ID = 'fsiPzT50ZiM';
const ID2 = 'aB1-2_cD3eF';

describe('extractYoutubeId', () => {
  it.each([
    ['bare id', ID, ID],
    ['bare id padded', `  ${ID}  `, ID],
    ['watch', `https://www.youtube.com/watch?v=${ID}`, ID],
    ['watch no www', `https://youtube.com/watch?v=${ID}`, ID],
    ['watch mobile', `https://m.youtube.com/watch?v=${ID}`, ID],
    ['watch music', `https://music.youtube.com/watch?v=${ID}`, ID],
    [
      'watch extra params',
      `https://www.youtube.com/watch?v=${ID}&si=abc&list=PL1&t=42s`,
      ID,
    ],
    ['watch v not first', `https://www.youtube.com/watch?t=42s&v=${ID}`, ID],
    ['watch uppercase host', `https://WWW.YOUTUBE.COM/watch?v=${ID}`, ID],
    ['watch missing scheme', `www.youtube.com/watch?v=${ID}`, ID],
    ['youtu.be', `https://youtu.be/${ID}`, ID],
    ['youtu.be with si', `https://youtu.be/${ID}?si=abc123&t=5`, ID],
    ['youtu.be missing scheme', `youtu.be/${ID}`, ID],
    ['shorts', `https://www.youtube.com/shorts/${ID}`, ID],
    [
      'shorts with params',
      `https://www.youtube.com/shorts/${ID}?feature=share`,
      ID,
    ],
    ['embed', `https://www.youtube.com/embed/${ID}`, ID],
    ['live', `https://www.youtube.com/live/${ID}`, ID],
    ['dash underscore id', `https://youtu.be/${ID2}`, ID2],
  ])('accepts %s', (_label, input, expected) => {
    expect(extractYoutubeId(input)).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['non-string', 123],
    ['short id', 'abc123'],
    ['long id', 'fsiPzT50ZiMxx'],
    ['bad chars', 'fsiPzT50ZiM!'],
    ['id with space', 'fsiPzT50 ZiM'],
    ['other host', `https://vimeo.com/watch?v=${ID}`],
    ['lookalike subdomain', `https://youtube.com.evil.com/watch?v=${ID}`],
    ['lookalike suffix', `https://notyoutube.com/watch?v=${ID}`],
    ['lookalike prefix', `https://fakeyoutube.com/watch?v=${ID}`],
    ['www youtu.be', `https://www.youtu.be/${ID}`],
    ['watch without v', 'https://www.youtube.com/watch?list=PL1'],
    ['playlist url', 'https://www.youtube.com/playlist?list=PL1'],
    ['channel url', 'https://www.youtube.com/@somuchannel'],
    ['shorts without id', 'https://www.youtube.com/shorts/'],
    ['youtu.be root', 'https://youtu.be/'],
    ['not a url', 'just some words here'],
    ['bad id in watch', 'https://www.youtube.com/watch?v=short'],
  ])('rejects %s', (_label, input) => {
    expect(extractYoutubeId(input as any)).toBeNull();
  });

  it('never throws', () => {
    expect(() => extractYoutubeId('https://[::1/watch?v=broken')).not.toThrow();
    expect(extractYoutubeId('https://[::1/watch?v=broken')).toBeNull();
  });
});
