import { derivePlainText, parseLrc } from './lrc-parser';

describe('parseLrc', () => {
  it('parses a basic timestamped line', () => {
    expect(parseLrc('[00:01.00]Hello world')).toEqual([
      { t: 1000, text: 'Hello world' },
    ]);
  });

  it('supports multiple timestamps on one line', () => {
    expect(parseLrc('[00:01.00][00:05.50]Chorus')).toEqual([
      { t: 1000, text: 'Chorus' },
      { t: 5500, text: 'Chorus' },
    ]);
  });

  it('skips metadata tags', () => {
    const input = [
      '[ti:Song Title]',
      '[ar:The Artist]',
      '[al:The Album]',
      '[by:Someone]',
      '[offset:+120]',
      '[00:02.00]First line',
    ].join('\n');
    expect(parseLrc(input)).toEqual([{ t: 2000, text: 'First line' }]);
  });

  it('parses centisecond and millisecond precision', () => {
    expect(parseLrc('[00:01.23]Centis')).toEqual([{ t: 1230, text: 'Centis' }]);
    expect(parseLrc('[00:01.234]Millis')).toEqual([
      { t: 1234, text: 'Millis' },
    ]);
    expect(parseLrc('[00:01.2]Decis')).toEqual([{ t: 1200, text: 'Decis' }]);
    expect(parseLrc('[01:02.05]Later')).toEqual([{ t: 62050, text: 'Later' }]);
  });

  it('drops empty-text lines', () => {
    const input = '[00:01.00]\n[00:02.00]   \n[00:03.00]Word';
    expect(parseLrc(input)).toEqual([{ t: 3000, text: 'Word' }]);
  });

  it('sorts unsorted input by time', () => {
    const input = '[00:05.00]Second\n[00:01.00]First\n[00:03.00]Middle';
    expect(parseLrc(input)).toEqual([
      { t: 1000, text: 'First' },
      { t: 3000, text: 'Middle' },
      { t: 5000, text: 'Second' },
    ]);
  });

  it('skips lines without timestamps', () => {
    expect(parseLrc('just some text\n[00:01.00]Timed')).toEqual([
      { t: 1000, text: 'Timed' },
    ]);
  });

  it('handles CRLF line endings', () => {
    expect(parseLrc('[00:01.00]One\r\n[00:02.00]Two')).toEqual([
      { t: 1000, text: 'One' },
      { t: 2000, text: 'Two' },
    ]);
  });

  it('keeps an unrecognized bracket group in the line text', () => {
    expect(parseLrc('[00:12.00][Chorus] la la')).toEqual([
      { t: 12000, text: '[Chorus] la la' },
    ]);
  });

  it('drops lines holding only metadata tags', () => {
    const input = '[ar:X]\n[AR:Y]\n[ti:Title]\n[00:01.00]Timed';
    expect(parseLrc(input)).toEqual([{ t: 1000, text: 'Timed' }]);
  });

  it('returns an empty list for empty input', () => {
    expect(parseLrc('')).toEqual([]);
    expect(parseLrc(null)).toEqual([]);
    expect(parseLrc(undefined)).toEqual([]);
  });
});

describe('derivePlainText', () => {
  it('joins line texts with newlines', () => {
    expect(
      derivePlainText([
        { t: 1000, text: 'Line one' },
        { t: 2000, text: 'Line two' },
      ]),
    ).toBe('Line one\nLine two');
  });

  it('keeps bracketed labels in the derived plain text', () => {
    expect(derivePlainText(parseLrc('[00:12.00][Chorus] la la'))).toBe(
      '[Chorus] la la',
    );
  });
});
